'use client'

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useParams, useRouter } from 'next/navigation'
import {
  DataTable,
  DialogShell,
  RowActionMenu,
  SingleValueEditDialog,
  TableViewport,
} from '@clerum/frontend-components'
import { useConfirmDialog } from '@components/ConfirmDialog'
import { DetailPageShell } from '@components/DetailPageShell'
import { RestoreInvitationConfirmDialog } from '@components/RestoreInvitationConfirmDialog'
import { SelectionDropdown } from '@components/SelectionDropdown'
import { TabBar } from '@components/TabBar'
import { TeamRolePermissionEditor } from '@components/TeamRolePermissionEditor'
import { useToast } from '@components/Toast'
import { CONTROL_ROUTES } from '@constants/routes'
import { partitionVisibleAccess } from '@lib/accessVisibility'
import {
  applyAgentAccessCompatibilityUpdate,
  effectiveAgentNamesForAccess,
} from '@lib/agentAccessCompatibility'
import { getAgentDisplayName } from '@lib/agentName'
import {
  describeRestoreInvitationError,
  describeRetiredMemberInvitationError,
} from '@lib/invitationError'
import { InviteMemberDialog } from '../../../../components/InviteMemberDialog'
import { IconUsers } from '../../../../components/Sidebar/icons'
import { IconMoreHorizontal, IconX } from '../../../../components/icons'
import {
  AdminInvitationPayload,
  AdminTeamPendingInvitation,
  HostResource,
  TeamMember,
  addAdminTeamMember,
  createAdminTeam,
  deleteAdminMember,
  deleteAdminTeam,
  getAdminTeam,
  getAdminTeamAgents,
  getAdminTeamContexts,
  getAdminTeamMembers,
  getAdminTeamPendingInvitations,
  getAdminUsers,
  getContexts,
  getHosts,
  inviteAdminTeamMember,
  isSilentApiError,
  renameAdminTeam,
  resendAdminTeamInvitation,
  revokeAdminTeamInvitation,
  updateAdminMemberRole,
  updateAdminTeamAgents,
  updateAdminTeamContexts,
} from '../../../../lib/api'
import { formatTeamRole, permissionsForTeamRole } from '../../../../lib/teamRoles'

type Role = 'admin' | 'inviter' | 'member'

type TeamTab = 'members' | 'agents'
const TEAM_TABS: TeamTab[] = ['members', 'agents']

const TEAM_TAB_LABELS: Record<TeamTab, string> = {
  members: 'Members',
  agents: 'Agents',
}

function parseTeamTab(value: string | undefined): TeamTab {
  if (value === 'contexts') return 'agents'
  return TEAM_TABS.includes(value as TeamTab) ? (value as TeamTab) : 'members'
}

function TeamActionsMenu({
  busy,
  onRename,
  onDelete,
}: {
  busy: boolean
  onRename: () => void
  onDelete: () => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function handleDocClick(event: MouseEvent) {
      if (!ref.current?.contains(event.target as Node)) setOpen(false)
    }
    function handleEsc(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', handleDocClick)
    document.addEventListener('keydown', handleEsc)
    return () => {
      document.removeEventListener('mousedown', handleDocClick)
      document.removeEventListener('keydown', handleEsc)
    }
  }, [open])

  return (
    <div ref={ref} className="cu-kebab">
      <button
        type="button"
        aria-label="Team actions"
        aria-haspopup="menu"
        aria-expanded={open}
        className="cu-btn cu-btn--icon cu-btn--ghost cu-kebab__trigger"
        onClick={() => setOpen(value => !value)}
        disabled={busy}
      >
        <IconMoreHorizontal width={16} height={16} />
      </button>
      {open ? (
        <div role="menu" className="cu-kebab__menu">
          <button
            type="button"
            role="menuitem"
            className="cu-kebab__item"
            onClick={() => {
              setOpen(false)
              onRename()
            }}
          >
            Rename team
          </button>
          <button
            type="button"
            role="menuitem"
            className="cu-kebab__item cu-kebab__item--danger"
            onClick={() => {
              setOpen(false)
              onDelete()
            }}
          >
            Delete
          </button>
        </div>
      ) : null}
    </div>
  )
}

export default function TeamDetailsPage() {
  const params = useParams<{ teamId: string; tab?: string }>()
  const router = useRouter()
  const { showToast } = useToast()
  const teamId = decodeURIComponent(params.teamId || '')
  const isNew = teamId === 'new'
  const { confirm, confirmDialog } = useConfirmDialog()

  const [activeTab, setActiveTab] = useState<TeamTab>(() => parseTeamTab(params.tab))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [initialLoading, setInitialLoading] = useState(true)

  const [showDeleteTeamConfirm, setShowDeleteTeamConfirm] = useState(false)
  const [deletingTeam, setDeletingTeam] = useState(false)
  const [deleteTeamDialogError, setDeleteTeamDialogError] = useState('')

  const [teamName, setTeamName] = useState('')
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameError, setRenameError] = useState('')
  const [renameValid, setRenameValid] = useState(false)
  const [members, setMembers] = useState<TeamMember[]>([])
  const [pendingInvitations, setPendingInvitations] = useState<AdminTeamPendingInvitation[]>([])
  const [resendingInvitationId, setResendingInvitationId] = useState<string | null>(null)
  const [revokingInvitationId, setRevokingInvitationId] = useState<string | null>(null)
  const [users, setUsers] = useState<
    Array<{
      id: string
      email: string
      name: string | null
      activeTeamCount: number
      displayName: string | null
    }>
  >([])
  const [memberRoleDrafts, setMemberRoleDrafts] = useState<Record<string, Role>>({})
  const [roleEditMember, setRoleEditMember] = useState<TeamMember | null>(null)
  const [roleEditDraft, setRoleEditDraft] = useState<Role>('member')

  const [showAddMember, setShowAddMember] = useState(false)
  const [addMemberMode, setAddMemberMode] = useState<'existing' | 'invite'>('existing')
  const [selectedUserIdsToAdd, setSelectedUserIdsToAdd] = useState<string[]>([])
  const [selectedRoleToAdd, setSelectedRoleToAdd] = useState<Role>('member')
  const [inviteName, setInviteName] = useState('')
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<'admin' | 'inviter' | 'member'>('member')
  const [addingMember, setAddingMember] = useState(false)
  const [addMemberError, setAddMemberError] = useState('')
  // The invitation the route refused for a removed member's address, kept so
  // a confirmation resends exactly the same request with the restore reason.
  const [restoreInvitation, setRestoreInvitation] = useState<{
    payload: AdminInvitationPayload
    removedAt: string | null
  } | null>(null)
  const [restoreInvitationSending, setRestoreInvitationSending] = useState(false)
  const [restoreInvitationError, setRestoreInvitationError] = useState('')
  const restoreInvitationSendingRef = useRef(false)

  const [showAddAgent, setShowAddAgent] = useState(false)
  const [agentAccessDialogError, setAgentAccessDialogError] = useState('')
  const [agentSearchQuery, setAgentSearchQuery] = useState('')

  const [availableContextIds, setAvailableContextIds] = useState<string[]>([])
  const [assignedContextIds, setAssignedContextIds] = useState<string[]>([])
  const [deletedContextIds, setDeletedContextIds] = useState<string[]>([])
  const [hosts, setHosts] = useState<HostResource[]>([])
  const [assignedAgentNames, setAssignedAgentNames] = useState<string[]>([])
  const [observedAgentNames, setObservedAgentNames] = useState<string[]>([])
  const [selectedAgentNamesToAdd, setSelectedAgentNamesToAdd] = useState<string[]>([])

  const existingMemberIds = useMemo(() => new Set(members.map(m => m.id)), [members])
  const hostNameOptions = useMemo(
    () =>
      Array.from(
        new Set((hosts || []).map(host => String(host.metadata?.name || '').trim()).filter(Boolean))
      ).sort((a, b) => a.localeCompare(b)),
    [hosts]
  )
  const effectiveAgentNames = useMemo(
    () =>
      effectiveAgentNamesForAccess({
        assignedAgentNames,
        assignedContextIds,
        hosts,
      }),
    [assignedAgentNames, assignedContextIds, hosts]
  )

  // Membership tables store the Context name; spec.contextId is only an alias.
  function contextIdFromResource(item: { metadata?: { name?: string } }) {
    return item.metadata?.name ?? ''
  }

  async function loadTeamData(
    resolvedTeamId: string,
    visibleContextIds = availableContextIds,
    visibleAgentNames = hostNameOptions
  ) {
    const [team, teamMembers, teamContexts, teamAgents, pendingInv] = await Promise.all([
      getAdminTeam(resolvedTeamId),
      getAdminTeamMembers(resolvedTeamId),
      getAdminTeamContexts(resolvedTeamId),
      getAdminTeamAgents(resolvedTeamId),
      getAdminTeamPendingInvitations(resolvedTeamId),
    ])
    setTeamName(team.name || '')
    const nextMembers = Array.isArray(teamMembers.items) ? teamMembers.items : []
    setMembers(nextMembers)
    setPendingInvitations(
      Array.isArray(pendingInv.items) ? (pendingInv.items as AdminTeamPendingInvitation[]) : []
    )
    setMemberRoleDrafts(
      nextMembers.reduce(
        (acc, member) => ({ ...acc, [member.id]: member.role }),
        {} as Record<string, Role>
      )
    )
    const contextPartition = partitionVisibleAccess(
      Array.isArray(teamContexts.contextIds) ? teamContexts.contextIds : [],
      visibleContextIds,
      Array.isArray(teamContexts.deletedContextIds) ? teamContexts.deletedContextIds : []
    )
    const agentPartition = partitionVisibleAccess(
      Array.isArray(teamAgents.agentNames) ? teamAgents.agentNames : [],
      visibleAgentNames,
      Array.isArray(teamAgents.deletedAgentNames) ? teamAgents.deletedAgentNames : []
    )
    setAssignedContextIds(contextPartition.active)
    setDeletedContextIds(contextPartition.deleted)
    setAssignedAgentNames(agentPartition.active)
    setObservedAgentNames([
      ...(teamAgents.agentNames || []),
      ...(teamAgents.deletedAgentNames || []),
    ])
  }

  useEffect(() => {
    async function loadReferenceData() {
      setBusy(true)
      setInitialLoading(true)
      setError('')
      try {
        const [usersData, contextsData, hostsData] = await Promise.all([
          getAdminUsers(''),
          getContexts(),
          getHosts(),
        ])
        setUsers(Array.isArray(usersData.items) ? usersData.items : [])
        setHosts(Array.isArray(hostsData.items) ? hostsData.items : [])
        const ids = (contextsData.items || [])
          .map(item => contextIdFromResource(item as never))
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b))
        const hostNames = Array.from(
          new Set(
            (hostsData.items || [])
              .map(host => String(host.metadata?.name || '').trim())
              .filter(Boolean)
          )
        ).sort((a, b) => a.localeCompare(b))
        setAvailableContextIds(ids)
        if (!isNew) {
          await loadTeamData(teamId, ids, hostNames)
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to load team data')
      } finally {
        setBusy(false)
        setInitialLoading(false)
      }
    }
    void loadReferenceData()
  }, [isNew, teamId])

  async function createTeamFlow() {
    if (!teamName.trim()) {
      setError('Team name is required.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const created = await createAdminTeam(teamName.trim())
      showToast('Team created.', { tone: 'success' })
      router.replace(CONTROL_ROUTES.usersAndTeams.team(created.id))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create team')
    } finally {
      setBusy(false)
    }
  }

  function startEditingName() {
    setRenameError('')
    setRenameValid(Boolean(teamName.trim()))
    setRenameOpen(true)
  }

  async function saveTeamName(value: string) {
    const trimmed = value.trim()
    if (!trimmed || isNew) return
    setBusy(true)
    setRenameError('')
    try {
      await renameAdminTeam(teamId, trimmed)
      setTeamName(trimmed)
      try {
        const authoritative = await getAdminTeam(teamId)
        setTeamName(authoritative.name || trimmed)
      } catch (refreshError) {
        const message =
          refreshError instanceof Error
            ? `Team renamed, but the latest team could not be reloaded: ${refreshError.message}`
            : 'Team renamed, but the latest team could not be reloaded.'
        setRenameOpen(false)
        setError(message)
        showToast(message, { tone: 'error' })
        return
      }
      setRenameOpen(false)
      showToast('Team renamed.', { tone: 'success' })
    } catch (e) {
      setRenameError(e instanceof Error ? e.message : 'Failed to rename team')
    } finally {
      setBusy(false)
    }
  }

  async function addMember() {
    if (isNew || selectedUserIdsToAdd.length === 0) return
    setAddingMember(true)
    setAddMemberError('')
    try {
      await Promise.all(
        selectedUserIdsToAdd.map(userId => addAdminTeamMember(teamId, userId, selectedRoleToAdd))
      )
      await loadTeamData(teamId)
      const addedUserIds = selectedUserIdsToAdd
      const addedUser = users.find(u => u.id === addedUserIds[0])
      setSelectedUserIdsToAdd([])
      setShowAddMember(false)
      showToast(
        addedUserIds.length === 1
          ? `${addedUser?.displayName || addedUser?.name || addedUserIds[0]} added to team as ${formatTeamRole(selectedRoleToAdd)}.`
          : `${addedUserIds.length} members added to team as ${formatTeamRole(selectedRoleToAdd)}.`,
        { tone: 'success' }
      )
    } catch (e) {
      setAddMemberError(e instanceof Error ? e.message : 'Failed to add member to team')
    } finally {
      setAddingMember(false)
    }
  }

  async function finishInvitation(payload: AdminInvitationPayload) {
    setInviteName('')
    setInviteEmail('')
    setInviteRole('member')
    setShowAddMember(false)
    await loadTeamData(teamId)
    showToast(`Invitation sent to ${payload.email} as ${formatTeamRole(payload.role)}.`, {
      tone: 'success',
    })
  }

  async function inviteMember() {
    if (isNew || !inviteName.trim() || !inviteEmail.trim()) return
    setAddingMember(true)
    setAddMemberError('')
    const payload: AdminInvitationPayload = {
      name: inviteName.trim(),
      email: inviteEmail.trim().toLowerCase(),
      role: inviteRole,
    }
    try {
      await inviteAdminTeamMember(teamId, payload)
      await finishInvitation(payload)
    } catch (e) {
      const retired = describeRetiredMemberInvitationError(e)
      if (retired) {
        setRestoreInvitationError('')
        setRestoreInvitation({ payload, removedAt: retired.removedAt })
        return
      }
      const message = e instanceof Error ? e.message : 'Failed to create invitation'
      setAddMemberError(message)
      showToast(message, { tone: 'error' })
    } finally {
      setAddingMember(false)
    }
  }

  async function confirmRestoreInvitation(reason: string) {
    if (isNew || !restoreInvitation || restoreInvitationSendingRef.current) return
    restoreInvitationSendingRef.current = true
    setRestoreInvitationSending(true)
    setRestoreInvitationError('')
    const { payload } = restoreInvitation
    try {
      await inviteAdminTeamMember(teamId, { ...payload, restoreRemovedMember: { reason } })
      setRestoreInvitation(null)
      await finishInvitation(payload)
    } catch (e) {
      // A 401 already went through the session-expiry handler.
      if (isSilentApiError(e)) return
      // Like the plain invite: the dialog keeps the error, and the toast still
      // shows it when the invitation was sent but the team reload failed.
      const message = describeRestoreInvitationError(e)
      setRestoreInvitationError(message)
      showToast(message, { tone: 'error' })
    } finally {
      restoreInvitationSendingRef.current = false
      setRestoreInvitationSending(false)
    }
  }

  function dismissAddMemberDialog() {
    setShowAddMember(false)
    if (addMemberMode === 'invite') {
      setInviteName('')
      setInviteEmail('')
      setInviteRole('member')
      setAddMemberError('')
    }
  }

  async function resendPendingInvitation(inv: AdminTeamPendingInvitation) {
    if (isNew) return
    setResendingInvitationId(inv.id)
    setError('')
    try {
      await resendAdminTeamInvitation(teamId, inv.id)
      showToast(`Invitation email sent to ${inv.email}.`, { tone: 'success' })
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to resend invitation email'
      setError(message)
      showToast(message, { tone: 'error' })
    } finally {
      setResendingInvitationId(null)
    }
  }

  async function cancelPendingInvitation(inv: AdminTeamPendingInvitation) {
    if (isNew) return
    const shouldCancel = await confirm({
      title: 'Cancel Invitation',
      message: `Cancel invitation to ${inv.email}? The link in their email will stop working.`,
      confirmLabel: 'Cancel invitation',
      tone: 'danger',
    })
    if (!shouldCancel) return

    setRevokingInvitationId(inv.id)
    setError('')
    try {
      await revokeAdminTeamInvitation(teamId, inv.id)
      await loadTeamData(teamId)
      showToast(`Invitation cancelled for ${inv.email}.`, { tone: 'success' })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to cancel invitation')
    } finally {
      setRevokingInvitationId(null)
    }
  }

  async function updateRole(memberId: string, nextRole?: Role) {
    if (isNew) return
    const role = nextRole || memberRoleDrafts[memberId]
    if (!role) return
    setBusy(true)
    setError('')
    try {
      await updateAdminMemberRole(teamId, memberId, role)
      const member = members.find(m => m.id === memberId)
      const previousRole = member?.role
      await loadTeamData(teamId)
      showToast(
        `${member?.name || member?.email || 'Member'} role changed from ${formatTeamRole(previousRole)} to ${formatTeamRole(role)}.`,
        { tone: 'success' }
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update member role')
    } finally {
      setBusy(false)
    }
  }

  async function removeMember(memberId: string) {
    if (isNew) return
    const member = members.find(m => m.id === memberId)
    const shouldRemove = await confirm({
      title: 'Remove member?',
      message: `Remove ${member?.name || member?.email || 'this member'} from ${teamName || 'this team'}?`,
      confirmLabel: 'Remove member',
      tone: 'danger',
    })
    if (!shouldRemove) return
    setBusy(true)
    setError('')
    try {
      await deleteAdminMember(teamId, memberId)
      await loadTeamData(teamId)
      showToast(`${member?.name || member?.email || 'Member'} removed from the team.`, {
        tone: 'success',
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to remove member')
    } finally {
      setBusy(false)
    }
  }

  async function saveAgents(next: string[], message: string): Promise<boolean> {
    if (isNew) return false
    setBusy(true)
    setError('')
    setAgentAccessDialogError('')
    try {
      const normalized = Array.from(new Set(next.map(v => v.trim()).filter(Boolean)))
      const [updatedAgents, updatedContexts] = await applyAgentAccessCompatibilityUpdate({
        hosts,
        loadCurrentContextIds: async () => {
          const current = await getAdminTeamContexts(teamId)
          return Array.isArray(current.contextIds) ? current.contextIds : []
        },
        nextGrantedAgentNames: normalized,
        updateAgents: agentNames => updateAdminTeamAgents(teamId, agentNames, observedAgentNames),
        updateContexts: contextIds => updateAdminTeamContexts(teamId, contextIds),
      })
      const agentPartition = partitionVisibleAccess(
        updatedAgents.agentNames || [],
        hostNameOptions,
        updatedAgents.deletedAgentNames || []
      )
      const contextPartition = partitionVisibleAccess(
        updatedContexts.contextIds || [],
        availableContextIds,
        updatedContexts.deletedContextIds || []
      )
      setAssignedAgentNames(agentPartition.active)
      setObservedAgentNames([
        ...(updatedAgents.agentNames || []),
        ...(updatedAgents.deletedAgentNames || []),
      ])
      setAssignedContextIds(contextPartition.active)
      setDeletedContextIds(contextPartition.deleted)
      setSelectedAgentNamesToAdd([])
      showToast(message, { tone: 'success' })
      return true
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to update team agents'
      setError(message)
      setAgentAccessDialogError(message)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function revokeAgentAccess(agentName: string) {
    const shouldRevoke = await confirm({
      title: 'Revoke Agent Access',
      message: `Revoke ${teamName || 'this team'}'s access to ${agentName}?`,
      confirmLabel: 'Revoke',
      tone: 'danger',
    })
    if (!shouldRevoke) return

    await saveAgents(
      effectiveAgentNames.filter(name => name !== agentName),
      'Team agent access updated.'
    )
  }

  async function deleteTeamPermanently() {
    if (isNew) return
    setDeletingTeam(true)
    setDeleteTeamDialogError('')
    setError('')
    try {
      await deleteAdminTeam(teamId)
      setShowDeleteTeamConfirm(false)
      showToast('Team deleted.', { tone: 'success' })
      router.push(CONTROL_ROUTES.usersAndTeams.teams)
    } catch (e) {
      setDeleteTeamDialogError(e instanceof Error ? e.message : 'Failed to delete team')
    } finally {
      setDeletingTeam(false)
    }
  }

  const availableMemberOptions = useMemo(
    () =>
      users
        .filter(user => !existingMemberIds.has(user.id))
        .map(user => ({
          value: user.id,
          label: user.displayName || user.name || user.email || user.id,
          badge: user.email || user.id,
        })),
    [existingMemberIds, users]
  )
  const availableAgentOptions = useMemo(
    () =>
      hostNameOptions
        .filter(agentName => !effectiveAgentNames.includes(agentName))
        .map(agentName => ({
          value: agentName,
          label: getAgentDisplayName(agentName, hosts),
          badge: agentName,
        })),
    [effectiveAgentNames, hostNameOptions, hosts]
  )

  useEffect(() => {
    setActiveTab(parseTeamTab(params.tab))
  }, [params.tab])

  function teamTabHref(tab: TeamTab): string {
    return CONTROL_ROUTES.usersAndTeams.teamTab(teamId, tab)
  }

  function selectTab(tab: TeamTab) {
    setActiveTab(tab)
    router.replace(teamTabHref(tab))
  }

  const activeTabAction =
    !isNew && activeTab === 'members' ? (
      <button
        type="button"
        className="cu-btn cu-btn--primary cu-btn--sm"
        onClick={() => {
          setShowAddMember(true)
          setAddMemberError('')
        }}
        disabled={busy}
      >
        Add member
      </button>
    ) : !isNew && activeTab === 'agents' ? (
      <button
        type="button"
        className="cu-btn cu-btn--primary cu-btn--sm"
        onClick={() => {
          setAgentAccessDialogError('')
          setSelectedAgentNamesToAdd([])
          setAgentSearchQuery('')
          setShowAddAgent(true)
        }}
        disabled={busy}
      >
        Add agent
      </button>
    ) : null

  return (
    <DetailPageShell<TeamTab>
      activeTab={activeTab}
      actions={
        isNew ? null : (
          <>
            <TeamActionsMenu
              busy={busy}
              onRename={startEditingName}
              onDelete={() => {
                setDeleteTeamDialogError('')
                setShowDeleteTeamConfirm(true)
              }}
            />
            {activeTabAction}
          </>
        )
      }
      backLabel="Back to teams"
      contentClassName={isNew ? undefined : 'cu-detail-content-stack--panel-continuation'}
      error={error}
      icon={<IconUsers />}
      onBack={() => router.push(CONTROL_ROUTES.usersAndTeams.teams)}
      onTabChange={selectTab}
      subtitle={
        isNew
          ? 'Name the new team.'
          : initialLoading
            ? 'Loading team details...'
            : 'Members and agent access.'
      }
      tabAriaLabel="Team sections"
      tabs={
        isNew
          ? undefined
          : TEAM_TABS.map(tab => ({
              value: tab,
              label: TEAM_TAB_LABELS[tab],
              href: teamTabHref(tab),
            }))
      }
      title={isNew ? 'Create team' : initialLoading && !teamName ? 'Team' : teamName || teamId}
      contentMode={isNew ? 'card' : 'plain'}
    >
      {isNew ? (
        <div className="cu-card">
          <div className="cu-card__body">
            <div className="cu-form-stack">
              <div className="cu-field">
                <label htmlFor="new-team-name">Team name</label>
                <input
                  id="new-team-name"
                  value={teamName}
                  onChange={e => setTeamName(e.target.value)}
                  placeholder="Team name"
                  disabled={busy}
                />
              </div>
            </div>
            <div className="cu-save-bar">
              <button
                type="button"
                className="cu-btn cu-btn--primary"
                onClick={() => void createTeamFlow()}
                disabled={busy || !teamName.trim()}
              >
                {busy ? 'Creating…' : 'Create team'}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <>
            {activeTab === 'members' && (
              <>
                <p className="cu-muted cu-detail-section-copy">Team members and their roles.</p>
                {initialLoading ? (
                  <TableViewport className="cu-table-wrap">
                    <DataTable className="eft-table cu-table">
                      <thead>
                        <tr>
                          <th>Member</th>
                          <th>Email</th>
                          <th>Role</th>
                          <th>Can Invite Members</th>
                          <th>Can Delete Members</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {[1, 2, 3].map(i => (
                          <tr key={i}>
                            <td>
                              <div
                                className="cu-skeleton cu-skeleton--cell"
                                style={{ width: '8rem' }}
                              ></div>
                            </td>
                            <td>
                              <div
                                className="cu-skeleton cu-skeleton--cell"
                                style={{ width: '12rem' }}
                              ></div>
                            </td>
                            <td>
                              <div
                                className="cu-skeleton cu-skeleton--cell"
                                style={{ width: '6rem' }}
                              ></div>
                            </td>
                            <td>
                              <div
                                className="cu-skeleton cu-skeleton--cell"
                                style={{ width: '4rem' }}
                              ></div>
                            </td>
                            <td>
                              <div
                                className="cu-skeleton cu-skeleton--cell"
                                style={{ width: '4rem' }}
                              ></div>
                            </td>
                            <td></td>
                          </tr>
                        ))}
                      </tbody>
                    </DataTable>
                  </TableViewport>
                ) : (
                  <>
                    {pendingInvitations.length > 0 && (
                      <div style={{ marginBottom: '1.25rem' }}>
                        <p
                          className="cu-muted"
                          style={{
                            fontSize: '0.8125rem',
                            fontWeight: 600,
                            margin: '0 0 0.5rem',
                            textTransform: 'uppercase',
                            letterSpacing: '0.04em',
                          }}
                        >
                          Pending invitations
                        </p>
                        <TableViewport className="cu-table-wrap">
                          <DataTable className="eft-table cu-table">
                            <thead>
                              <tr>
                                <th>Email</th>
                                <th>Role</th>
                                <th>Invited</th>
                                <th></th>
                              </tr>
                            </thead>
                            <tbody>
                              {pendingInvitations.map(inv => (
                                <tr key={inv.id}>
                                  <td>{inv.email}</td>
                                  <td>{formatTeamRole(inv.role)}</td>
                                  <td
                                    style={{
                                      color: 'var(--cu-text-muted)',
                                      fontSize: '0.875rem',
                                    }}
                                  >
                                    {new Date(inv.created_at).toLocaleString()}
                                  </td>
                                  <td style={{ textAlign: 'right' }}>
                                    <div
                                      style={{
                                        display: 'flex',
                                        gap: '0.35rem',
                                        justifyContent: 'flex-end',
                                        flexWrap: 'wrap',
                                      }}
                                    >
                                      <button
                                        type="button"
                                        className="cu-btn cu-btn--sm"
                                        onClick={() => void resendPendingInvitation(inv)}
                                        disabled={
                                          busy ||
                                          resendingInvitationId === inv.id ||
                                          revokingInvitationId === inv.id
                                        }
                                      >
                                        {resendingInvitationId === inv.id
                                          ? 'Sending…'
                                          : 'Resend email'}
                                      </button>
                                      <button
                                        type="button"
                                        className="cu-btn cu-btn--ghost cu-btn--sm"
                                        style={{ color: 'var(--cu-danger)' }}
                                        onClick={() => void cancelPendingInvitation(inv)}
                                        disabled={
                                          busy ||
                                          resendingInvitationId === inv.id ||
                                          revokingInvitationId === inv.id
                                        }
                                      >
                                        {revokingInvitationId === inv.id ? 'Cancelling…' : 'Cancel'}
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </DataTable>
                        </TableViewport>
                      </div>
                    )}
                    {members.length === 0 ? (
                      <div className="cu-empty" style={{ padding: '0.5rem 0' }}>
                        {pendingInvitations.length > 0
                          ? 'No active members yet.'
                          : 'No members yet.'}
                      </div>
                    ) : (
                      <TableViewport className="cu-table-wrap">
                        <DataTable className="eft-table cu-table">
                          <thead>
                            <tr>
                              <th>Member</th>
                              <th>Email</th>
                              <th>Role</th>
                              <th>Can Invite Members</th>
                              <th>Can Delete Members</th>
                              <th></th>
                            </tr>
                          </thead>
                          <tbody>
                            {members.map(member => {
                              const permissions = permissionsForTeamRole(member.role)
                              return (
                                <tr key={member.id}>
                                  <td>
                                    <button
                                      type="button"
                                      className="cu-link"
                                      onClick={() =>
                                        router.push(CONTROL_ROUTES.usersAndTeams.user(member.id))
                                      }
                                    >
                                      {member.name || '-'}
                                    </button>
                                  </td>
                                  <td>{member.email}</td>
                                  <td>
                                    <span style={{ color: 'var(--cu-text-muted)' }}>
                                      {formatTeamRole(member.role)}
                                    </span>
                                  </td>
                                  <td className="cu-permission-cell">
                                    <input
                                      type="checkbox"
                                      checked={permissions.canInviteMembers}
                                      readOnly
                                      disabled
                                      aria-label={`${member.email} can invite members`}
                                    />
                                  </td>
                                  <td className="cu-permission-cell">
                                    <input
                                      type="checkbox"
                                      checked={permissions.canDeleteMembers}
                                      readOnly
                                      disabled
                                      aria-label={`${member.email} can delete members`}
                                    />
                                  </td>
                                  <td>
                                    <RowActionMenu
                                      ariaLabel={`Actions for ${member.email}`}
                                      actions={[
                                        {
                                          key: 'edit-role',
                                          label: 'Edit role',
                                          disabled: busy,
                                          onSelect: () => {
                                            setRoleEditMember(member)
                                            setRoleEditDraft(member.role)
                                          },
                                        },
                                        {
                                          key: 'remove',
                                          label: 'Remove member',
                                          danger: true,
                                          disabled: busy,
                                          onSelect: () => void removeMember(member.id),
                                        },
                                      ]}
                                    />
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </DataTable>
                      </TableViewport>
                    )}
                  </>
                )}
              </>
            )}

            {activeTab === 'agents' && (
              <>
                <p className="cu-muted cu-detail-section-copy">Agents this team may use.</p>
                <TableViewport className="cu-table-wrap">
                  <DataTable className="eft-table cu-table">
                    <thead>
                      <tr>
                        <th>Agent</th>
                        <th>Agent ID</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {initialLoading ? (
                        [1, 2, 3].map(i => (
                          <tr key={i}>
                            <td>
                              <div
                                className="cu-skeleton cu-skeleton--cell"
                                style={{ width: '10rem' }}
                              ></div>
                            </td>
                            <td>
                              <div
                                className="cu-skeleton cu-skeleton--cell"
                                style={{ width: '8rem' }}
                              ></div>
                            </td>
                            <td></td>
                          </tr>
                        ))
                      ) : effectiveAgentNames.length === 0 ? (
                        <tr>
                          <td colSpan={3}>
                            <div className="cu-empty cu-empty--compact">No agent access yet.</div>
                          </td>
                        </tr>
                      ) : (
                        effectiveAgentNames.map(agentName => {
                          // Rename propagation: display name (spec.host) — same
                          // resolution as the add-agent picker on this page. Links
                          // and actions stay keyed by the immutable slug.
                          // Review R1-H1: display names are not unique, so keep
                          // the slug visible as the stable identity and include
                          // it in the action label to target duplicates safely.
                          const agentDisplayName = getAgentDisplayName(agentName, hosts)
                          const agentRowLabel =
                            agentDisplayName === agentName
                              ? agentDisplayName
                              : `${agentDisplayName} (${agentName})`
                          return (
                            <tr key={agentName}>
                              <td>
                                <button
                                  type="button"
                                  className="cu-link"
                                  onClick={() =>
                                    router.push(CONTROL_ROUTES.agents.detail(agentName))
                                  }
                                >
                                  {agentDisplayName}
                                </button>
                              </td>
                              <td>
                                <span className="cu-access-agent-id">{agentName}</span>
                              </td>
                              <td className="cu-table__cell-actions">
                                <RowActionMenu
                                  ariaLabel={`Actions for agent ${agentRowLabel}`}
                                  actions={[
                                    {
                                      key: 'view',
                                      label: 'View agent details',
                                      onSelect: () =>
                                        router.push(CONTROL_ROUTES.agents.detail(agentName)),
                                    },
                                    {
                                      key: 'revoke',
                                      label: 'Revoke agent access',
                                      danger: true,
                                      disabled: busy,
                                      onSelect: () => void revokeAgentAccess(agentName),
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
              </>
            )}
          </>
        </>
      )}

      {roleEditMember ? (
        <div
          className="cu-modal-backdrop"
          role="presentation"
          onMouseDown={event => {
            if (event.target === event.currentTarget && !busy) setRoleEditMember(null)
          }}
        >
          <section
            className="cu-modal-panel cu-modal-panel--narrow"
            role="dialog"
            aria-modal="true"
            aria-labelledby="team-member-role-edit-title"
            onMouseDown={event => event.stopPropagation()}
          >
            <div className="cu-modal-panel__head">
              <h3 id="team-member-role-edit-title" className="cu-modal-panel__title">
                Edit member permissions
              </h3>
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--ghost"
                onClick={() => setRoleEditMember(null)}
                disabled={busy}
                aria-label="Close"
              >
                <IconX width={18} height={18} />
              </button>
            </div>
            <p className="cu-modal-copy">
              {roleEditMember.name || roleEditMember.email} on {teamName || 'this team'}.
            </p>
            <TeamRolePermissionEditor
              idPrefix="team-member-role-edit"
              role={roleEditDraft}
              onChange={setRoleEditDraft}
              disabled={busy}
            />
            <div className="cu-modal-panel__foot">
              <button
                type="button"
                className="cu-btn cu-btn--ghost cu-btn--sm"
                onClick={() => setRoleEditMember(null)}
                disabled={busy}
              >
                Cancel
              </button>
              <button
                type="button"
                className="cu-btn cu-btn--primary"
                onClick={async () => {
                  await updateRole(roleEditMember.id, roleEditDraft)
                  setRoleEditMember(null)
                }}
                disabled={busy}
              >
                {busy ? 'Saving…' : 'Save permissions'}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      <DialogShell
        busy={addingMember}
        error={addMemberError || undefined}
        footer={
          <>
            <button
              className="eft-dialog__button eft-dialog__button--secondary"
              disabled={addingMember}
              onClick={dismissAddMemberDialog}
              type="button"
            >
              Cancel
            </button>
            <button
              className="eft-dialog__button eft-dialog__button--primary"
              disabled={
                addingMember ||
                (addMemberMode === 'existing'
                  ? selectedUserIdsToAdd.length === 0
                  : !inviteName.trim() || !inviteEmail.trim())
              }
              onClick={() => void (addMemberMode === 'existing' ? addMember() : inviteMember())}
              type="button"
            >
              {addingMember
                ? addMemberMode === 'existing'
                  ? 'Adding…'
                  : 'Sending…'
                : addMemberMode === 'existing'
                  ? selectedUserIdsToAdd.length > 1
                    ? 'Add members'
                    : 'Add member'
                  : 'Send invite'}
            </button>
          </>
        }
        onDismiss={dismissAddMemberDialog}
        open={showAddMember}
        size="large"
        title="Add member"
      >
        <TabBar<'existing' | 'invite'>
          ariaLabel="Member creation mode"
          activeValue={addMemberMode}
          className="cu-tabs--flush"
          onChange={setAddMemberMode}
          options={[
            { value: 'existing', label: 'Existing member', disabled: addingMember },
            { value: 'invite', label: 'Invite by email', disabled: addingMember },
          ]}
        />

        {addMemberMode === 'existing' ? (
          <>
            <div className="cu-field">
              <label htmlFor="team-member-picker">Members</label>
              <SelectionDropdown
                id="team-member-picker"
                inline
                value={selectedUserIdsToAdd}
                onChange={setSelectedUserIdsToAdd}
                options={availableMemberOptions}
                placeholder="Select members"
                searchPlaceholder="Search members..."
                selectionLabel="Selected members"
                emptyLabel="No available members."
                disabled={addingMember}
              />
            </div>
            <div className="cu-field">
              <label htmlFor="team-member-role">Role</label>
              <select
                id="team-member-role"
                value={selectedRoleToAdd}
                onChange={e => setSelectedRoleToAdd(e.target.value as Role)}
                disabled={addingMember}
              >
                <option value="member">Participant</option>
                <option value="inviter">Inviter</option>
                <option value="admin">Leader</option>
              </select>
            </div>
          </>
        ) : (
          <InviteMemberDialog
            isOpen
            embedded
            showFooter={false}
            busy={addingMember}
            name={inviteName}
            email={inviteEmail}
            role={inviteRole}
            teamId={teamId}
            teams={[{ id: teamId, name: teamName || teamId }]}
            lockedTeamId={teamId}
            title="Invite member by email"
            submitLabel="Send invite"
            onClose={dismissAddMemberDialog}
            onNameChange={setInviteName}
            onEmailChange={setInviteEmail}
            onRoleChange={setInviteRole}
            onTeamChange={() => undefined}
            onSubmit={() => void inviteMember()}
          />
        )}
      </DialogShell>

      {restoreInvitation ? (
        <RestoreInvitationConfirmDialog
          busy={restoreInvitationSending}
          error={restoreInvitationError}
          onCancel={() => setRestoreInvitation(null)}
          onConfirm={reason => void confirmRestoreInvitation(reason)}
          removedAt={restoreInvitation.removedAt}
          teams={[{ name: teamName || teamId, role: restoreInvitation.payload.role }]}
        />
      ) : null}

      <DialogShell
        busy={busy}
        error={agentAccessDialogError || undefined}
        footer={
          <>
            <button
              className="eft-dialog__button eft-dialog__button--secondary"
              disabled={busy}
              onClick={() => {
                if (busy) return
                setShowAddAgent(false)
                setSelectedAgentNamesToAdd([])
                setAgentAccessDialogError('')
                setAgentSearchQuery('')
              }}
              type="button"
            >
              Cancel
            </button>
            <button
              className="eft-dialog__button eft-dialog__button--primary"
              disabled={busy || selectedAgentNamesToAdd.length === 0}
              onClick={async () => {
                const saved = await saveAgents(
                  [...effectiveAgentNames, ...selectedAgentNamesToAdd],
                  selectedAgentNamesToAdd.length === 1
                    ? 'Team agent access updated.'
                    : 'Team agents access updated.'
                )
                if (saved) {
                  setShowAddAgent(false)
                  setAgentSearchQuery('')
                }
              }}
              type="button"
            >
              {busy ? 'Adding…' : selectedAgentNamesToAdd.length > 1 ? 'Add agents' : 'Add agent'}
            </button>
          </>
        }
        onDismiss={() => {
          if (busy) return
          setShowAddAgent(false)
          setSelectedAgentNamesToAdd([])
          setAgentAccessDialogError('')
          setAgentSearchQuery('')
        }}
        open={showAddAgent}
        size="large"
        title="Add agent access"
      >
        <div className="cu-field">
          <label htmlFor="team-agent-picker">Agents</label>
          <SelectionDropdown
            className="cu-agent-grant-picker"
            disabled={busy}
            emptyLabel={agentSearchQuery.trim() ? 'No matching agents.' : 'No available agents.'}
            id="team-agent-picker"
            inline
            onChange={setSelectedAgentNamesToAdd}
            onSearchQueryChange={setAgentSearchQuery}
            options={availableAgentOptions}
            placeholder="Select agents"
            searchPlaceholder="Search agents..."
            selectionLabel="Selected agents"
            value={selectedAgentNamesToAdd}
          />
        </div>
      </DialogShell>

      {showDeleteTeamConfirm && (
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
            if (e.target === e.currentTarget && !deletingTeam) setShowDeleteTeamConfirm(false)
          }}
        >
          <div
            className="cu-modal-panel"
            style={{ width: 'min(28rem, 96vw)' }}
            role="alertdialog"
            aria-labelledby="confirm-delete-team"
            onClick={e => e.stopPropagation()}
          >
            <div className="cu-modal-panel__head">
              <strong id="confirm-delete-team" style={{ fontSize: '1rem', lineHeight: 1.35 }}>
                Delete team permanently?
              </strong>
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--ghost"
                onClick={() => setShowDeleteTeamConfirm(false)}
                disabled={deletingTeam}
                aria-label="Close"
              >
                <IconX width={18} height={18} />
              </button>
            </div>
            <p className="cu-muted" style={{ fontSize: '0.875rem', margin: '0 0 1rem' }}>
              This removes <strong>{teamName || teamId}</strong> and cannot be undone.
            </p>
            {deleteTeamDialogError ? (
              <div className="cu-banner cu-banner--error" style={{ marginBottom: '0.75rem' }}>
                {deleteTeamDialogError}
              </div>
            ) : null}
            <div className="cu-modal-panel__foot">
              <button
                type="button"
                className="cu-btn cu-btn--ghost cu-btn--sm"
                onClick={() => setShowDeleteTeamConfirm(false)}
                disabled={deletingTeam}
              >
                Cancel
              </button>
              <button
                type="button"
                className="cu-btn cu-btn--primary"
                style={{ background: 'var(--cu-danger)', borderColor: 'var(--cu-danger)' }}
                onClick={() => void deleteTeamPermanently()}
                disabled={deletingTeam}
              >
                {deletingTeam ? 'Deleting…' : 'Delete team'}
              </button>
            </div>
          </div>
        </div>
      )}

      <SingleValueEditDialog
        discardLabel="Cancel"
        error={renameError || undefined}
        initialValue={teamName}
        isValid={renameValid}
        onDismiss={() => {
          if (busy) return
          setRenameOpen(false)
          setRenameError('')
        }}
        onSave={value => void saveTeamName(value)}
        open={renameOpen}
        pending={busy}
        renderEditor={({ value, onChange, disabled }) => (
          <div className="cu-field">
            <label htmlFor="rename-team-name">Team name</label>
            <input
              aria-label="Team name"
              disabled={disabled}
              id="rename-team-name"
              onChange={event => {
                setRenameValid(Boolean(event.target.value.trim()))
                onChange(event.target.value)
              }}
              value={value}
            />
          </div>
        )}
        saveLabel="Rename team"
        title="Rename team"
      />

      {confirmDialog}
    </DetailPageShell>
  )
}
