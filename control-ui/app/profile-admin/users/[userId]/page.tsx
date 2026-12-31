'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import {
  DataTable,
  DialogShell,
  SimpleEditDialog,
  TableViewport,
} from '@clerum/frontend-components'
import { useConfirmDialog } from '@components/ConfirmDialog'
import { DetailPageShell } from '@components/DetailPageShell'
import { IdentityModeNotice } from '@components/IdentityModeNotice'
import { MemberAccessSection } from '@components/MemberAccessSection'
import { MemberAddressDialog } from '@components/MemberAddressDialog'
import { PersonChangeDialog } from '@components/PersonChangeDialog'
import type { PersonChangeTarget } from '@components/PersonChangeDialog/types'
import { RowActionsMenu } from '@components/RowActionsMenu'
import { SelectionDropdown } from '@components/SelectionDropdown'
import { TeamRolePermissionEditor } from '@components/TeamRolePermissionEditor'
import { useToast } from '@components/Toast'
import { Button, CheckboxField } from '@components/ui'
import { MEMBER_REMOVAL_ENDS } from '@constants/memberRemoval'
import { CONTROL_ROUTES } from '@constants/routes'
import { partitionVisibleAccess } from '@lib/accessVisibility'
import { describeAdministratorError, describeOldAccountError } from '@lib/administratorErrors'
import {
  AGENT_ACCESS_CHANNELS_NOTE,
  applyAgentAccessCompatibilityUpdate,
  describeAgentSaveError,
  effectiveAgentNamesForAccess,
  teamAccessNote,
  teamsKeepingAgent,
} from '@lib/agentAccessCompatibility'
import { getAgentDisplayName } from '@lib/agentName'
import { useAdministrators } from '@lib/hooks/useAdministrators'
import { useIdentityCapabilities } from '@lib/hooks/useIdentityCapabilities'
import { saysIdentityCapabilitiesChanged } from '@lib/identityCapabilities'
import { observedPersonOf } from '@lib/observedPerson'
import type { ObservedPerson } from '@lib/observedPerson.types'
import type { DeleteCandidateTeam } from '@lib/profileAdminDelete'
import { formatTeamNames, getSoloMemberTeamsForUser } from '@lib/profileAdminDelete'
import { IconUsers } from '../../../../components/Sidebar/icons'
import { UserApprovalMediumsPanel } from '../../../../components/UserApprovalMediumsPanel'
import { IconRefresh, IconX } from '../../../../components/icons'
import {
  AdminUserChannels,
  DeleteAdminUserRequest,
  HostResource,
  addAdminTeamMember,
  apiGet,
  createDeleteAdminUserRequest,
  deleteAdminMember,
  deleteAdminTeam,
  deleteAdminUser,
  getAdminTeam,
  getAdminTeams,
  getAdminUserAgents,
  getAdminUserContext,
  getAdminUserContexts,
  getAdminUserTeams,
  getAgentTeams,
  getContexts,
  getHosts,
  updateAdminMemberRole,
  updateAdminUserAgents,
  updateAdminUserContext,
  updateAdminUserContexts,
} from '../../../../lib/api'
import {
  type CommunicationChannelItem,
  formatCommunicationChannelConfirmedAt,
} from '../../../../lib/communicationChannels'
import { formatTeamRole, permissionsForTeamRole } from '../../../../lib/teamRoles'

type TeamRole = 'admin' | 'inviter' | 'member'

type UserTab = 'contact' | 'linked-accounts' | 'communication-channels' | 'teams' | 'agents'
const USER_TABS: UserTab[] = [
  'contact',
  'linked-accounts',
  'communication-channels',
  'teams',
  'agents',
]

const USER_TAB_LABELS: Record<UserTab, string> = {
  contact: 'Contact',
  'linked-accounts': 'Linked accounts',
  'communication-channels': 'Communication Channels',
  teams: 'Teams',
  agents: 'Agents',
}

function parseUserTab(value: string | undefined): UserTab {
  if (value === 'contexts') return 'agents'
  return USER_TABS.includes(value as UserTab) ? (value as UserTab) : 'contact'
}

export default function UserDetailsPage() {
  const params = useParams<{ userId: string; tab?: string }>()
  const userId = decodeURIComponent(params.userId || '')
  // Another person is another page: a late answer or an open dialog never meets the next one.
  return <UserDetails key={userId} userId={userId} tab={params.tab} />
}

function UserDetails({ userId, tab }: { userId: string; tab: string | undefined }) {
  const router = useRouter()
  const { showToast } = useToast()
  const { confirm, confirmDialog } = useConfirmDialog()
  const deleteUserTeamCheckIdRef = useRef(0)
  const deleteUserRequestRef = useRef<DeleteAdminUserRequest | null>(null)

  const identity = useIdentityCapabilities()
  const mode = identity.capabilities?.identityMode
  const unified = mode === 'canonical'
  const modeUnknown = identity.failed || mode === 'unavailable'
  const administrators = useAdministrators(unified)
  // Only with unified accounts, where the answer says who administers.
  const [person, setPerson] = useState<ObservedPerson | null>(null)
  const administers = person?.isAdministrator === true
  const removed = person?.isRemoved === true
  const isCurrent = administrators.list?.admins.some(
    admin => admin.isCurrent && admin.id === userId
  )
  const [personToChange, setPersonToChange] = useState<PersonChangeTarget | null>(null)
  const [changingAddress, setChangingAddress] = useState(false)
  const [addressToConfirm, setAddressToConfirm] = useState('')
  const loadIdRef = useRef(0)

  const [activeTab, setActiveTab] = useState<UserTab>(() => parseUserTab(tab))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [initialLoading, setInitialLoading] = useState(true)
  const [linkedAccountsRefreshDisabled, setLinkedAccountsRefreshDisabled] = useState(true)
  const [refreshLinkedAccounts, setRefreshLinkedAccounts] = useState<(() => void) | null>(null)
  const [editingContact, setEditingContact] = useState(false)
  const [contactDialogError, setContactDialogError] = useState('')
  const [showAddAgent, setShowAddAgent] = useState(false)
  const [agentAccessDialogError, setAgentAccessDialogError] = useState('')
  const [showAddTeam, setShowAddTeam] = useState(false)
  const [addTeamDialogError, setAddTeamDialogError] = useState('')

  const [showDeleteUserConfirm, setShowDeleteUserConfirm] = useState(false)
  const [deletingUserAccount, setDeletingUserAccount] = useState(false)
  const [deleteUserDialogError, setDeleteUserDialogError] = useState('')
  const [deleteUserSoloTeams, setDeleteUserSoloTeams] = useState<DeleteCandidateTeam[]>([])
  const [deleteUserTeamCheckError, setDeleteUserTeamCheckError] = useState('')
  const [deleteUserTeamCheckLoading, setDeleteUserTeamCheckLoading] = useState(false)
  const [deleteEmptyTeamsWithUser, setDeleteEmptyTeamsWithUser] = useState(false)

  const [userName, setUserName] = useState('')
  const [emailDraft, setEmailDraft] = useState('')
  const [contactEmailsDraft, setContactEmailsDraft] = useState<string[]>([])
  const [slackHandlesDraft, setSlackHandlesDraft] = useState<string[]>([])
  const [telegramIdsDraft, setTelegramIdsDraft] = useState<string[]>([])

  const registerLinkedAccountsRefresh = useCallback((refresh: (() => void) | null) => {
    setRefreshLinkedAccounts(() => refresh)
  }, [])
  const [contactNameInput, setContactNameInput] = useState('')
  const [contactEmailInput, setContactEmailInput] = useState('')
  const [contactEmailsInput, setContactEmailsInput] = useState<string[]>([])
  const [slackHandlesInput, setSlackHandlesInput] = useState<string[]>([])
  const [telegramIdsInput, setTelegramIdsInput] = useState<string[]>([])
  const [newContactEmail, setNewContactEmail] = useState('')
  const [newSlackHandle, setNewSlackHandle] = useState('')
  const [newTelegramId, setNewTelegramId] = useState('')

  const [availableContextIds, setAvailableContextIds] = useState<string[]>([])
  const [assignedContextIds, setAssignedContextIds] = useState<string[]>([])
  const [deletedContextIds, setDeletedContextIds] = useState<string[]>([])
  const [hosts, setHosts] = useState<HostResource[]>([])
  const [assignedAgentNames, setAssignedAgentNames] = useState<string[]>([])
  const [observedAgentNames, setObservedAgentNames] = useState<string[]>([])
  const [selectedAgentNamesToAdd, setSelectedAgentNamesToAdd] = useState<string[]>([])
  const [agentSearchQuery, setAgentSearchQuery] = useState('')
  const [communicationChannels, setCommunicationChannels] = useState<CommunicationChannelItem[]>([])

  const [userTeams, setUserTeams] = useState<Array<{ id: string; name: string; role: TeamRole }>>(
    []
  )
  const [allTeams, setAllTeams] = useState<
    Array<{ id: string; name: string; memberCount: number }>
  >([])
  const [selectedTeamIdsToAdd, setSelectedTeamIdsToAdd] = useState<string[]>([])
  const [selectedRoleToAdd, setSelectedRoleToAdd] = useState<TeamRole>('member')
  const [roleEditTeam, setRoleEditTeam] = useState<{
    id: string
    name: string
    role: TeamRole
  } | null>(null)
  const [roleEditDraft, setRoleEditDraft] = useState<TeamRole>('member')

  const existingTeamIds = useMemo(() => new Set(userTeams.map(team => team.id)), [userTeams])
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
  const availableTeamOptions = useMemo(
    () =>
      allTeams
        .filter(team => !existingTeamIds.has(team.id))
        .map(team => ({
          value: team.id,
          label: team.name,
          badge: team.memberCount === 1 ? '1 member' : `${team.memberCount} members`,
        })),
    [allTeams, existingTeamIds]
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
  const userCommunicationConversations = useMemo(
    () =>
      communicationChannels.flatMap(channel => {
        const channelName = channel.metadata?.name || ''
        return (channel.spec?.telegram || [])
          .filter(group => group.confirmedByUserId === userId)
          .map(group => ({
            channelName,
            conversation: group,
          }))
      }),
    [communicationChannels, userId]
  )

  useEffect(() => {
    setActiveTab(parseUserTab(tab))
  }, [tab])

  useEffect(() => {
    if (activeTab === 'linked-accounts') setLinkedAccountsRefreshDisabled(true)
  }, [activeTab])

  function userTabHref(tab: UserTab): string {
    return CONTROL_ROUTES.usersAndTeams.userTab(userId, tab)
  }

  function selectTab(tab: UserTab) {
    setActiveTab(tab)
    router.replace(userTabHref(tab))
  }

  function uniqueTrimmed(values: string[], lowerCase = false): string[] {
    const seen = new Set<string>()
    const output: string[] = []
    values.forEach(raw => {
      const trimmed = (lowerCase ? raw.toLowerCase() : raw).trim()
      if (!trimmed || seen.has(trimmed)) return
      seen.add(trimmed)
      output.push(trimmed)
    })
    return output
  }

  const contactFormDirty =
    contactNameInput.trim() !== userName.trim() ||
    contactEmailInput.trim().toLowerCase() !== emailDraft.trim().toLowerCase() ||
    JSON.stringify(uniqueTrimmed([...contactEmailsInput, newContactEmail], true)) !==
      JSON.stringify(contactEmailsDraft) ||
    JSON.stringify(uniqueTrimmed([...slackHandlesInput, newSlackHandle])) !==
      JSON.stringify(slackHandlesDraft) ||
    JSON.stringify(uniqueTrimmed([...telegramIdsInput, newTelegramId])) !==
      JSON.stringify(telegramIdsDraft)

  function openContactEditor() {
    setContactNameInput(userName)
    setContactEmailInput(emailDraft)
    setContactEmailsInput([...contactEmailsDraft])
    setSlackHandlesInput([...slackHandlesDraft])
    setTelegramIdsInput([...telegramIdsDraft])
    setNewContactEmail('')
    setNewSlackHandle('')
    setNewTelegramId('')
    setContactDialogError('')
    setEditingContact(true)
  }

  function closeContactEditor() {
    if (busy) return
    setEditingContact(false)
    setContactDialogError('')
    setNewContactEmail('')
    setNewSlackHandle('')
    setNewTelegramId('')
  }

  // Membership tables store the Context name; spec.contextId is only an alias.
  function contextIdFromResource(item: { metadata?: { name?: string } }) {
    return item.metadata?.name ?? ''
  }

  async function loadData() {
    const loadId = loadIdRef.current + 1
    loadIdRef.current = loadId
    setBusy(true)
    setError('')
    try {
      const [
        context,
        contexts,
        contextAccess,
        teamsData,
        userTeamsData,
        hostsData,
        userAgentAccess,
        communicationChannelsData,
      ] = await Promise.all([
        getAdminUserContext(userId),
        getContexts(),
        getAdminUserContexts(userId),
        getAdminTeams(),
        getAdminUserTeams(userId),
        getHosts(),
        getAdminUserAgents(userId),
        apiGet(
          `/api/v1/admin/communication-channels?confirmedByUserId=${encodeURIComponent(userId)}`
        ) as Promise<{ items?: CommunicationChannelItem[] }>,
      ])

      if (loadIdRef.current !== loadId) return
      setPerson(context.adminGeneration === undefined ? null : observedPersonOf(context))
      setEmailDraft(context.email || '')
      setUserName(context.name || context.displayName || context.email || '')
      setContactEmailsDraft(uniqueTrimmed(context.channels.emails || [], true))
      setSlackHandlesDraft(uniqueTrimmed(context.channels.slackUserNames || []))
      setTelegramIdsDraft(uniqueTrimmed(context.channels.telegramIds || []))
      const ids = (contexts.items || [])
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
      const contextPartition = partitionVisibleAccess(
        Array.isArray(contextAccess.contextIds) ? contextAccess.contextIds : [],
        ids,
        Array.isArray(contextAccess.deletedContextIds) ? contextAccess.deletedContextIds : []
      )
      const agentPartition = partitionVisibleAccess(
        Array.isArray(userAgentAccess.agentNames) ? userAgentAccess.agentNames : [],
        hostNames,
        Array.isArray(userAgentAccess.deletedAgentNames) ? userAgentAccess.deletedAgentNames : []
      )
      setAssignedContextIds(contextPartition.active)
      setDeletedContextIds(contextPartition.deleted)
      setAllTeams(Array.isArray(teamsData.items) ? teamsData.items : [])
      setUserTeams(Array.isArray(userTeamsData.items) ? userTeamsData.items : [])
      setHosts(Array.isArray(hostsData.items) ? hostsData.items : [])
      setAssignedAgentNames(agentPartition.active)
      setObservedAgentNames([
        ...(userAgentAccess.agentNames || []),
        ...(userAgentAccess.deletedAgentNames || []),
      ])
      setCommunicationChannels(communicationChannelsData.items || [])
      setAvailableContextIds(ids)
    } catch (e) {
      if (loadIdRef.current !== loadId) return
      setError(e instanceof Error ? e.message : 'Failed to load member details')
    } finally {
      if (loadIdRef.current === loadId) {
        setBusy(false)
        setInitialLoading(false)
      }
    }
  }

  useEffect(() => {
    void loadData()
    return () => {
      loadIdRef.current += 1
    }
  }, [])

  function refreshPerson() {
    administrators.reload()
    void loadData()
  }

  function showPerson(next: ObservedPerson) {
    setPerson(next)
    setEmailDraft(next.email)
    // Their teams and agents ended with the account.
    if (next.isRemoved) refreshPerson()
  }

  async function saveProfile(): Promise<boolean> {
    setBusy(true)
    setError('')
    setContactDialogError('')
    try {
      const channels: AdminUserChannels = {
        emails: uniqueTrimmed([...contactEmailsInput, newContactEmail], true),
        slackUserNames: uniqueTrimmed([...slackHandlesInput, newSlackHandle]),
        telegramIds: uniqueTrimmed([...telegramIdsInput, newTelegramId]),
      }
      const payload: { email?: string; name: string; channels: AdminUserChannels } = {
        // With unified accounts the address has a request of its own.
        ...(mode === 'legacy' ? { email: contactEmailInput.trim().toLowerCase() } : {}),
        name: contactNameInput.trim(),
        channels,
      }
      const updated = await updateAdminUserContext(userId, payload)
      if (updated.adminGeneration !== undefined) setPerson(observedPersonOf(updated))
      setUserName(updated.name || updated.displayName || updated.email || '')
      setEmailDraft(updated.email || '')
      setContactEmailsDraft(uniqueTrimmed(updated.channels.emails || channels.emails, true))
      setSlackHandlesDraft(
        uniqueTrimmed(updated.channels.slackUserNames || channels.slackUserNames)
      )
      setTelegramIdsDraft(uniqueTrimmed(updated.channels.telegramIds || channels.telegramIds))
      setContactEmailsInput(uniqueTrimmed(updated.channels.emails || channels.emails, true))
      setSlackHandlesInput(
        uniqueTrimmed(updated.channels.slackUserNames || channels.slackUserNames)
      )
      setTelegramIdsInput(uniqueTrimmed(updated.channels.telegramIds || channels.telegramIds))
      setNewContactEmail('')
      setNewSlackHandle('')
      setNewTelegramId('')
      const requestedName = payload.name.trim()
      const persistedName = String(updated.name || updated.displayName || '').trim()
      if (requestedName && persistedName && requestedName !== persistedName) {
        setError(
          'Member name was not persisted by the API. The running control-api service is likely outdated and needs redeploy.'
        )
        showToast('Member contact channels updated, but name update was not applied.', {
          tone: 'success',
        })
      } else if (requestedName && !persistedName) {
        setError(
          'Member name was not returned by the API after save. The running control-api service is likely outdated.'
        )
        showToast('Member contact channels updated, but name update was not applied.', {
          tone: 'success',
        })
      } else {
        showToast('Member contact details updated.', { tone: 'success' })
      }
      return true
    } catch (e) {
      if (saysIdentityCapabilitiesChanged(e)) identity.reload()
      setContactDialogError(
        unified
          ? describeAdministratorError(e)
          : describeOldAccountError(e, 'Failed to update member profile')
      )
      return false
    } finally {
      setBusy(false)
    }
  }

  async function addUserToTeams(): Promise<boolean> {
    if (selectedTeamIdsToAdd.length === 0) return false
    const role = administers ? 'member' : selectedRoleToAdd
    setBusy(true)
    setAddTeamDialogError('')
    try {
      await Promise.all(
        selectedTeamIdsToAdd.map(teamId => addAdminTeamMember(teamId, userId, role))
      )
      const teams = await Promise.all(selectedTeamIdsToAdd.map(teamId => getAdminTeam(teamId)))
      setUserTeams(prev => [
        ...prev,
        ...teams.map(team => ({ id: team.id, name: team.name, role })),
      ])
      const addedCount = selectedTeamIdsToAdd.length
      setSelectedTeamIdsToAdd([])
      showToast(addedCount === 1 ? 'Member associated to team.' : 'Member associated to teams.', {
        tone: 'success',
      })
      return true
    } catch (e) {
      setAddTeamDialogError(e instanceof Error ? e.message : 'Failed to add member to team')
      return false
    } finally {
      setBusy(false)
    }
  }

  async function updateUserTeamRole(teamId: string, role: TeamRole) {
    setBusy(true)
    setError('')
    try {
      await updateAdminMemberRole(teamId, userId, role)
      setUserTeams(current => current.map(team => (team.id === teamId ? { ...team, role } : team)))
      showToast('Member team permissions updated.', { tone: 'success' })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to update team permissions')
    } finally {
      setBusy(false)
    }
  }

  async function removeUserFromTeam(team: { id: string; name: string }) {
    const shouldRemove = await confirm({
      title: 'Remove member from team?',
      message: `Remove ${userName || emailDraft || 'this member'} from ${team.name}?`,
      confirmLabel: 'Remove member',
      tone: 'danger',
    })
    if (!shouldRemove) return
    setBusy(true)
    setError('')
    try {
      await deleteAdminMember(team.id, userId)
      setUserTeams(current => current.filter(item => item.id !== team.id))
      showToast('Member removed from team.', { tone: 'success' })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to remove member from team')
    } finally {
      setBusy(false)
    }
  }

  // `next` holds direct grants only. An Agent shown because of a Context is not
  // one: sending it would grant it, and add its holder to the Agent's channels.
  async function saveAgents(
    next: string[],
    removedAgentNames: string[],
    message: string
  ): Promise<boolean> {
    setBusy(true)
    setError('')
    setAgentAccessDialogError('')
    try {
      const normalized = Array.from(new Set(next.map(v => v.trim()).filter(Boolean)))
      const [updatedAgents, updatedContexts] = await applyAgentAccessCompatibilityUpdate({
        hosts,
        loadCurrentContextIds: async () => {
          const current = await getAdminUserContexts(userId)
          return Array.isArray(current.contextIds) ? current.contextIds : []
        },
        nextGrantedAgentNames: normalized,
        removedAgentNames,
        updateAgents: agentNames => updateAdminUserAgents(userId, agentNames, observedAgentNames),
        updateContexts: contextIds => updateAdminUserContexts(userId, contextIds),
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
      const message = describeAgentSaveError(e, 'Failed to update member agent access')
      setError(message)
      setAgentAccessDialogError(message)
      return false
    } finally {
      setBusy(false)
    }
  }

  function closeAddAgentDialog() {
    if (busy) return
    setShowAddAgent(false)
    setSelectedAgentNamesToAdd([])
    setAgentAccessDialogError('')
    setAgentSearchQuery('')
  }

  async function grantSelectedAgents() {
    const saved = await saveAgents(
      [...assignedAgentNames, ...selectedAgentNamesToAdd],
      [],
      selectedAgentNamesToAdd.length === 1 ? 'Agent access updated.' : 'Agents access updated.'
    )
    if (saved) setShowAddAgent(false)
  }

  async function revokeAgentAccess(agentName: string) {
    let keepingTeams = ''
    setBusy(true)
    setError('')
    try {
      const agentTeams = await getAgentTeams(agentName)
      keepingTeams = teamsKeepingAgent(userTeams, agentTeams.items || [])
    } catch (e) {
      // Without the agent's teams the dialog could not say what revoking leaves.
      setError(e instanceof Error ? e.message : 'Failed to load the teams with this agent')
      return
    } finally {
      setBusy(false)
    }
    const shouldRevoke = await confirm({
      title: 'Revoke Agent Access',
      message: `Revoke ${userName || emailDraft || 'this member'}'s access to ${agentName}?`,
      details: teamAccessNote(userName || emailDraft || userId, keepingTeams),
      confirmLabel: 'Revoke',
      tone: 'danger',
    })
    if (!shouldRevoke) return

    await saveAgents(
      assignedAgentNames.filter(name => name !== agentName),
      [agentName],
      'Agent access updated.'
    )
  }

  async function openDeleteUserConfirm() {
    const checkId = deleteUserTeamCheckIdRef.current + 1
    deleteUserTeamCheckIdRef.current = checkId
    setDeleteUserDialogError('')
    setDeleteUserTeamCheckError('')
    setDeleteUserSoloTeams([])
    setDeleteEmptyTeamsWithUser(false)
    setDeleteUserTeamCheckLoading(false)
    deleteUserRequestRef.current = createDeleteAdminUserRequest()
    setShowDeleteUserConfirm(true)
    if (userTeams.length === 0) return

    setDeleteUserTeamCheckLoading(true)
    try {
      const [userTeamsData, teamsData] = await Promise.all([
        getAdminUserTeams(userId),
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

  async function deleteUserPermanently() {
    setDeletingUserAccount(true)
    setDeleteUserDialogError('')
    setDeleteUserTeamCheckError('')
    const teamsToDelete = deleteEmptyTeamsWithUser ? deleteUserSoloTeams : []
    setError('')
    try {
      await deleteAdminUser(
        userId,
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
      setShowDeleteUserConfirm(false)
      deleteUserRequestRef.current = null
      if (failedTeams.length > 0) {
        showToast(
          `Member deleted, but ${failedTeams.length === 1 ? 'team' : 'teams'} could not be deleted: ${formatTeamNames(failedTeams)}.`,
          { tone: 'error' }
        )
      } else {
        showToast(
          teamsToDelete.length > 0
            ? `Member and ${teamsToDelete.length === 1 ? 'empty team' : 'empty teams'} deleted.`
            : 'Member deleted.',
          { tone: 'success' }
        )
      }
      router.push(CONTROL_ROUTES.usersAndTeams.users)
    } catch (e) {
      if (saysIdentityCapabilitiesChanged(e)) identity.reload()
      setDeleteUserDialogError(describeOldAccountError(e, 'Failed to delete member'))
    } finally {
      setDeletingUserAccount(false)
    }
  }

  const activeTabAction =
    removed && activeTab !== 'linked-accounts' ? null : activeTab === 'contact' ? (
      <button
        className="cu-btn cu-btn--primary cu-btn--sm"
        disabled={busy || initialLoading || (mode !== 'legacy' && !unified)}
        onClick={openContactEditor}
        type="button"
      >
        Edit
      </button>
    ) : activeTab === 'linked-accounts' ? (
      <button
        aria-label="Reload linked accounts"
        className="cu-btn cu-btn--icon cu-btn--ghost"
        disabled={linkedAccountsRefreshDisabled || !refreshLinkedAccounts}
        onClick={() => refreshLinkedAccounts?.()}
        title="Reload"
        type="button"
      >
        <IconRefresh width={16} height={16} />
      </button>
    ) : activeTab === 'teams' ? (
      <button
        type="button"
        className="cu-btn cu-btn--primary cu-btn--sm"
        onClick={() => {
          setAddTeamDialogError('')
          setShowAddTeam(true)
        }}
        disabled={busy}
      >
        Add to team
      </button>
    ) : activeTab === 'agents' ? (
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
        Grant agent
      </button>
    ) : null

  function renderContactChannelEditor({
    id,
    label,
    onChange,
    onNewValueChange,
    placeholder,
    values,
    newValue,
  }: {
    id: string
    label: string
    onChange: (values: string[]) => void
    onNewValueChange: (value: string) => void
    placeholder: string
    values: string[]
    newValue: string
  }) {
    const lowerCase = id === 'contact-emails-input'
    return (
      <div className="cu-field">
        <label htmlFor={id}>{label}</label>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 'var(--cu-space-05)',
            alignItems: 'center',
          }}
        >
          {values.map(value => (
            <span
              key={value}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 'var(--cu-space-0)',
                background: 'var(--cu-bg-elevated)',
                padding: 'var(--cu-space-05) var(--cu-space-1)',
                borderRadius: 'var(--cu-radius-sm)',
              }}
            >
              {value}
              <button
                aria-label={`Remove ${label.toLowerCase()} ${value}`}
                className="cu-btn cu-btn--icon cu-btn--danger-icon"
                disabled={busy}
                onClick={() => onChange(values.filter(item => item !== value))}
                style={{ padding: 0 }}
                type="button"
              >
                <IconX width={12} height={12} />
              </button>
            </span>
          ))}
          <input
            disabled={busy}
            id={id}
            onChange={event => onNewValueChange(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || !newValue.trim()) return
              event.preventDefault()
              onChange(uniqueTrimmed([...values, newValue], lowerCase))
              onNewValueChange('')
            }}
            placeholder={placeholder}
            value={newValue}
          />
        </div>
      </div>
    )
  }

  return (
    <DetailPageShell<UserTab>
      activeTab={activeTab}
      actions={activeTabAction}
      backLabel="Back to members"
      contentMode="plain"
      contentClassName="cu-detail-content-stack--panel-continuation"
      error={error}
      icon={<IconUsers />}
      onBack={() => router.push(CONTROL_ROUTES.usersAndTeams.users)}
      onTabChange={selectTab}
      subtitle={
        initialLoading
          ? 'Loading member details...'
          : 'Channels, linked accounts, connector access, teams, and agents.'
      }
      tabAriaLabel="Member sections"
      tabs={USER_TABS.map(tab => ({
        value: tab,
        label: USER_TAB_LABELS[tab],
        href: userTabHref(tab),
      }))}
      title={initialLoading && !userName ? 'Member' : userName || userId}
    >
      {person && removed ? (
        <div className="cu-banner cu-banner--warn" role="status">
          {person.name} was removed and can no longer sign in.
        </div>
      ) : null}
      {activeTab === 'contact' && (
        <>
          <p className="cu-muted cu-detail-section-copy">
            Primary email and channel identifiers used for routing.
          </p>

          <div className="cu-form-stack">
            <div className="cu-field">
              <div className="cu-field__label">Member name</div>
              <strong>{userName || '-'}</strong>
            </div>

            <div className="cu-field">
              <div className="cu-field__label">Primary email</div>
              <strong>{emailDraft || '-'}</strong>
              {/* Your own address changes in another way, so it has to be known who looks. */}
              {unified && person && !removed && (administrators.list || !administers) ? (
                <div>
                  <Button size="sm" onClick={() => setChangingAddress(true)} disabled={busy}>
                    Change email…
                  </Button>
                </div>
              ) : null}
              {addressToConfirm ? (
                <div className="cu-banner cu-banner--info" role="status">
                  A confirmation email was sent to {addressToConfirm}. Your address changes when you
                  confirm it there.
                </div>
              ) : null}
            </div>

            <div className="cu-field">
              <div className="cu-field__label">Contact emails</div>
              <strong>
                {contactEmailsDraft.length > 0 ? contactEmailsDraft.join(', ') : 'None'}
              </strong>
            </div>

            <div className="cu-field">
              <div className="cu-field__label">Slack handles</div>
              <strong>
                {slackHandlesDraft.length > 0 ? slackHandlesDraft.join(', ') : 'None'}
              </strong>
            </div>

            <div className="cu-field" style={{ marginBottom: 0 }}>
              <div className="cu-field__label">Telegram IDs</div>
              <strong>{telegramIdsDraft.length > 0 ? telegramIdsDraft.join(', ') : 'None'}</strong>
            </div>
          </div>

          {modeUnknown ? <IdentityModeNotice identity={identity} /> : null}
          {unified && person && !removed ? (
            <MemberAccessSection
              person={person}
              isCurrent={isCurrent}
              administrators={administrators}
              onChoose={change => setPersonToChange({ userId, change })}
            />
          ) : null}
          {mode === 'legacy' && !initialLoading && (
            <div
              style={{
                marginTop: '2rem',
                paddingTop: '1.25rem',
                borderTop: '1px solid var(--cu-border)',
              }}
            >
              <p className="cu-section-title" style={{ marginBottom: '0.5rem' }}>
                Danger zone
              </p>
              <p className="cu-muted" style={{ fontSize: '0.8125rem', marginBottom: '0.75rem' }}>
                Permanently delete this account. This ends its {MEMBER_REMOVAL_ENDS}.
              </p>
              <button
                type="button"
                className="cu-btn cu-btn--ghost cu-btn--sm"
                style={{ color: 'var(--cu-danger)' }}
                onClick={() => void openDeleteUserConfirm()}
                disabled={busy}
              >
                Delete account…
              </button>
            </div>
          )}
        </>
      )}

      {activeTab === 'linked-accounts' && (
        <UserApprovalMediumsPanel
          onRefreshDisabledChange={setLinkedAccountsRefreshDisabled}
          onRefreshHandlerChange={registerLinkedAccountsRefresh}
          userId={userId}
          memberName={userName || emailDraft || 'Member'}
          legacySlackHandles={slackHandlesDraft}
          legacyTelegramIds={telegramIdsDraft}
        />
      )}

      {activeTab === 'communication-channels' && (
        <>
          <p className="cu-muted cu-detail-section-copy">
            Conversations this member connected from Profile UI.
          </p>
          {initialLoading ? (
            <div className="cu-empty">Loading communication channels...</div>
          ) : userCommunicationConversations.length === 0 ? (
            <div className="cu-empty">No connected communication channel conversations.</div>
          ) : (
            <TableViewport className="cu-table-wrap">
              <DataTable className="eft-table cu-table">
                <thead>
                  <tr>
                    <th>Communication channel</th>
                    <th>Provider</th>
                    <th>Type</th>
                    <th>Name</th>
                    <th>Confirmed</th>
                  </tr>
                </thead>
                <tbody>
                  {userCommunicationConversations.map(({ channelName, conversation }) => (
                    <tr key={`${channelName}:${conversation.channelId || conversation.title}`}>
                      <td>
                        {channelName ? (
                          <Link href={CONTROL_ROUTES.externalChannels.edit(channelName)}>
                            {channelName}
                          </Link>
                        ) : (
                          <span className="cu-muted">Unknown</span>
                        )}
                      </td>
                      <td>Telegram</td>
                      <td>{conversation.chatType || 'Unknown'}</td>
                      <td>
                        {conversation.title ||
                          (conversation.handle
                            ? `@${conversation.handle.replace(/^@/, '')}`
                            : 'Unnamed conversation')}
                      </td>
                      <td>{formatCommunicationChannelConfirmedAt(conversation.confirmedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </TableViewport>
          )}
        </>
      )}

      {activeTab === 'teams' && (
        <>
          <p className="cu-muted cu-detail-section-copy">
            {administers
              ? 'Team memberships. An administrator manages every team whatever their role, so the role cannot be changed here.'
              : 'Team memberships and roles.'}
          </p>
          {initialLoading ? (
            <TableViewport className="cu-table-wrap">
              <DataTable className="eft-table cu-table">
                <thead>
                  <tr>
                    <th>Team</th>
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
                          style={{ width: '10rem' }}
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
          ) : userTeams.length === 0 ? (
            <div className="cu-empty" style={{ padding: '0.5rem 0' }}>
              Not a member of any team yet.
            </div>
          ) : (
            <TableViewport className="cu-table-wrap">
              <DataTable className="eft-table cu-table">
                <thead>
                  <tr>
                    <th>Team</th>
                    <th>Role</th>
                    {administers ? null : (
                      <>
                        <th>Can Invite Members</th>
                        <th>Can Delete Members</th>
                      </>
                    )}
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {userTeams.map(team => {
                    const permissions = permissionsForTeamRole(team.role)
                    return (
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
                        <td>
                          <span style={{ color: 'var(--cu-text-muted)', fontSize: '0.875rem' }}>
                            {formatTeamRole(team.role)}
                          </span>
                        </td>
                        {administers ? null : (
                          <>
                            <td className="cu-permission-cell">
                              <input
                                type="checkbox"
                                checked={permissions.canInviteMembers}
                                readOnly
                                disabled
                                aria-label={`${team.name} can invite members`}
                              />
                            </td>
                            <td className="cu-permission-cell">
                              <input
                                type="checkbox"
                                checked={permissions.canDeleteMembers}
                                readOnly
                                disabled
                                aria-label={`${team.name} can delete members`}
                              />
                            </td>
                          </>
                        )}
                        <td className="cu-table__cell-actions">
                          <RowActionsMenu
                            ariaLabel={`Actions for ${team.name}`}
                            actions={[
                              {
                                key: 'view',
                                label: 'View details',
                                onClick: () =>
                                  router.push(CONTROL_ROUTES.usersAndTeams.team(team.id)),
                              },
                              ...(administers
                                ? []
                                : [
                                    {
                                      key: 'edit',
                                      label: 'Edit permissions',
                                      onClick: () => {
                                        setRoleEditTeam(team)
                                        setRoleEditDraft(team.role)
                                      },
                                      disabled: busy,
                                    },
                                  ]),
                              {
                                key: 'remove',
                                label: 'Remove from team',
                                onClick: () => void removeUserFromTeam(team),
                                disabled: busy,
                                danger: true,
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

      {activeTab === 'agents' && (
        <>
          <p className="cu-muted cu-detail-section-copy">Agents this member may use.</p>
          <p className="cu-field__hint">{AGENT_ACCESS_CHANNELS_NOTE}</p>
          {initialLoading ? (
            <TableViewport className="cu-table-wrap">
              <DataTable className="eft-table cu-table">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {[1, 2, 3].map(i => (
                    <tr key={i}>
                      <td>
                        <div
                          className="cu-skeleton cu-skeleton--cell"
                          style={{ width: '10rem' }}
                        ></div>
                      </td>
                      <td></td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </TableViewport>
          ) : effectiveAgentNames.length === 0 ? (
            <div className="cu-empty" style={{ padding: '0.5rem 0' }}>
              No agent access yet.
            </div>
          ) : (
            <TableViewport className="cu-table-wrap">
              <DataTable className="eft-table cu-table">
                <thead>
                  <tr>
                    <th>Agent</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {effectiveAgentNames.map(agentName => {
                    // TASK-234: show the agent's display name (spec.host) —
                    // the same resolution the add-agent picker above uses — so
                    // a newly created or renamed agent reads by its name, not
                    // its immutable slug. Links/actions stay keyed by the slug.
                    // Review R1-H1: display names are not unique, so the slug
                    // stays visible as secondary identity whenever it differs,
                    // and the action label carries it to keep duplicates
                    // distinguishable and correctly targeted.
                    const agentDisplayName = getAgentDisplayName(agentName, hosts)
                    const agentRowLabel =
                      agentDisplayName === agentName
                        ? agentDisplayName
                        : `${agentDisplayName} (${agentName})`
                    return (
                      <tr key={agentName}>
                        <td>
                          <div className="cu-access-agent-copy">
                            <button
                              type="button"
                              className="cu-link"
                              onClick={() => router.push(CONTROL_ROUTES.agents.detail(agentName))}
                            >
                              {agentDisplayName}
                            </button>
                            {agentDisplayName !== agentName ? (
                              <span className="cu-access-agent-id">{agentName}</span>
                            ) : null}
                          </div>
                        </td>
                        <td className="cu-table__cell-actions">
                          <RowActionsMenu
                            ariaLabel={`Actions for ${agentRowLabel}`}
                            actions={[
                              {
                                key: 'view',
                                label: 'View details',
                                onClick: () => router.push(CONTROL_ROUTES.agents.detail(agentName)),
                              },
                              {
                                key: 'revoke',
                                label: 'Revoke access',
                                onClick: () => void revokeAgentAccess(agentName),
                                disabled: busy,
                                danger: true,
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

      {roleEditTeam ? (
        <div
          className="cu-modal-backdrop"
          role="presentation"
          onMouseDown={event => {
            if (event.target === event.currentTarget && !busy) setRoleEditTeam(null)
          }}
        >
          <section
            className="cu-modal-panel cu-modal-panel--narrow"
            role="dialog"
            aria-modal="true"
            aria-labelledby="user-team-role-edit-title"
            onMouseDown={event => event.stopPropagation()}
          >
            <div className="cu-modal-panel__head">
              <h3 id="user-team-role-edit-title" className="cu-modal-panel__title">
                Edit team permissions
              </h3>
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--ghost"
                onClick={() => setRoleEditTeam(null)}
                disabled={busy}
                aria-label="Close"
              >
                <IconX width={18} height={18} />
              </button>
            </div>
            <p className="cu-modal-copy">
              {userName || emailDraft || 'Member'} on {roleEditTeam.name}.
            </p>
            <TeamRolePermissionEditor
              idPrefix="user-team-role-edit"
              role={roleEditDraft}
              onChange={setRoleEditDraft}
              disabled={busy}
            />
            <div className="cu-modal-panel__foot">
              <button
                type="button"
                className="cu-btn cu-btn--ghost cu-btn--sm"
                onClick={() => setRoleEditTeam(null)}
                disabled={busy}
              >
                Cancel
              </button>
              <button
                type="button"
                className="cu-btn cu-btn--primary"
                onClick={async () => {
                  await updateUserTeamRole(roleEditTeam.id, roleEditDraft)
                  setRoleEditTeam(null)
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
        busy={busy}
        error={addTeamDialogError || undefined}
        footer={
          <>
            <button
              className="eft-dialog__button eft-dialog__button--secondary"
              disabled={busy}
              onClick={() => setShowAddTeam(false)}
              type="button"
            >
              Cancel
            </button>
            <button
              className="eft-dialog__button eft-dialog__button--primary"
              disabled={busy || selectedTeamIdsToAdd.length === 0}
              onClick={async () => {
                if (await addUserToTeams()) setShowAddTeam(false)
              }}
              type="button"
            >
              {busy ? 'Adding…' : selectedTeamIdsToAdd.length > 1 ? 'Add to teams' : 'Add to team'}
            </button>
          </>
        }
        onDismiss={() => setShowAddTeam(false)}
        open={showAddTeam}
        size="large"
        title="Add to team"
      >
        <div className="cu-field">
          <label htmlFor="member-team-picker">Teams</label>
          <SelectionDropdown
            id="member-team-picker"
            inline
            value={selectedTeamIdsToAdd}
            onChange={setSelectedTeamIdsToAdd}
            options={availableTeamOptions}
            placeholder="Select teams"
            searchPlaceholder="Search teams..."
            selectionLabel="Selected teams"
            emptyLabel="No available teams."
            disabled={busy}
          />
        </div>

        {administers ? null : (
          <div className="cu-field">
            <label htmlFor="member-team-role">Role</label>
            <select
              id="member-team-role"
              value={selectedRoleToAdd}
              onChange={e => setSelectedRoleToAdd(e.target.value as TeamRole)}
              disabled={busy}
            >
              <option value="member">{formatTeamRole('member')}</option>
              <option value="inviter">{formatTeamRole('inviter')}</option>
              <option value="admin">{formatTeamRole('admin')}</option>
            </select>
          </div>
        )}
      </DialogShell>

      <DialogShell
        busy={busy}
        error={agentAccessDialogError || undefined}
        footer={
          <>
            <button
              className="eft-dialog__button eft-dialog__button--secondary"
              disabled={busy}
              onClick={closeAddAgentDialog}
              type="button"
            >
              Cancel
            </button>
            <button
              className="eft-dialog__button eft-dialog__button--primary"
              disabled={busy || selectedAgentNamesToAdd.length === 0}
              onClick={() => void grantSelectedAgents()}
              type="button"
            >
              {busy
                ? 'Granting…'
                : selectedAgentNamesToAdd.length > 1
                  ? 'Grant agents'
                  : 'Grant agent'}
            </button>
          </>
        }
        onDismiss={closeAddAgentDialog}
        open={showAddAgent}
        size="large"
        title="Grant agent access"
      >
        <div className="cu-field">
          <label htmlFor="member-agent-picker">Agents</label>
          <SelectionDropdown
            className="cu-agent-grant-picker"
            disabled={busy}
            emptyLabel={agentSearchQuery.trim() ? 'No matching agents.' : 'No available agents.'}
            id="member-agent-picker"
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

      {showDeleteUserConfirm && (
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
            if (e.target === e.currentTarget && !deletingUserAccount)
              setShowDeleteUserConfirm(false)
          }}
        >
          <div
            className="cu-modal-panel"
            style={{ width: 'min(28rem, 96vw)' }}
            role="alertdialog"
            aria-labelledby="confirm-delete-user"
            onClick={e => e.stopPropagation()}
          >
            <div className="cu-modal-panel__head">
              <strong id="confirm-delete-user" style={{ fontSize: '1rem', lineHeight: 1.35 }}>
                Delete member account permanently?
              </strong>
              <button
                type="button"
                className="cu-btn cu-btn--icon cu-btn--ghost"
                onClick={() => setShowDeleteUserConfirm(false)}
                disabled={deletingUserAccount}
                aria-label="Close"
              >
                <IconX width={18} height={18} />
              </button>
            </div>
            <p className="cu-muted" style={{ fontSize: '0.875rem', margin: '0 0 1rem' }}>
              This removes <strong>{userName || emailDraft || userId}</strong> and cannot be undone.
              It ends their {MEMBER_REMOVAL_ENDS}.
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
                  disabled={deletingUserAccount}
                  label="Delete empty teams too"
                  description={`Also delete ${deleteUserSoloTeams.length === 1 ? 'this team' : 'these teams'} after the account is removed: ${formatTeamNames(deleteUserSoloTeams)}.`}
                  onChange={event => setDeleteEmptyTeamsWithUser(event.currentTarget.checked)}
                />
              </div>
            ) : null}
            {deleteUserDialogError ? (
              <div className="cu-banner cu-banner--error" style={{ marginBottom: '0.75rem' }}>
                {deleteUserDialogError}
              </div>
            ) : null}
            <div className="cu-modal-panel__foot">
              <button
                type="button"
                className="cu-btn cu-btn--ghost cu-btn--sm"
                onClick={() => setShowDeleteUserConfirm(false)}
                disabled={deletingUserAccount}
              >
                Cancel
              </button>
              <button
                type="button"
                className="cu-btn cu-btn--primary"
                style={{ background: 'var(--cu-danger)', borderColor: 'var(--cu-danger)' }}
                onClick={() => void deleteUserPermanently()}
                disabled={deletingUserAccount || deleteUserTeamCheckLoading}
              >
                {deletingUserAccount ? 'Deleting…' : 'Delete account'}
              </button>
            </div>
          </div>
        </div>
      )}
      <SimpleEditDialog
        description={
          mode === 'legacy'
            ? "Update this member's name, primary email, and contact channels."
            : "Update this member's name and contact channels."
        }
        error={contactDialogError || undefined}
        isDirty={contactFormDirty}
        isValid={unified || (mode === 'legacy' && Boolean(contactEmailInput.trim()))}
        onCancel={closeContactEditor}
        onSave={async () => {
          if (await saveProfile()) setEditingContact(false)
        }}
        open={editingContact}
        pending={busy}
        saveLabel="Save contact details"
        size="fit"
        title="Edit contact"
      >
        <div className="cu-form-stack cu-form-stack--wide">
          {modeUnknown ? <IdentityModeNotice identity={identity} /> : null}
          <div className="cu-field">
            <label htmlFor="contact-name-input">Member name</label>
            <input
              autoFocus
              disabled={busy}
              id="contact-name-input"
              onChange={event => setContactNameInput(event.target.value)}
              placeholder="Full name"
              value={contactNameInput}
            />
          </div>
          {mode === 'legacy' ? (
            <div className="cu-field">
              <label htmlFor="contact-primary-email-input">Primary email</label>
              <input
                disabled={busy}
                id="contact-primary-email-input"
                onChange={event => setContactEmailInput(event.target.value)}
                placeholder="user@example.com"
                value={contactEmailInput}
              />
            </div>
          ) : null}
          {renderContactChannelEditor({
            id: 'contact-emails-input',
            label: 'Contact emails',
            newValue: newContactEmail,
            onChange: setContactEmailsInput,
            onNewValueChange: setNewContactEmail,
            placeholder: 'Add email and press Enter',
            values: contactEmailsInput,
          })}
          {renderContactChannelEditor({
            id: 'contact-slack-input',
            label: 'Slack handles',
            newValue: newSlackHandle,
            onChange: setSlackHandlesInput,
            onNewValueChange: setNewSlackHandle,
            placeholder: 'Add handle and press Enter',
            values: slackHandlesInput,
          })}
          {renderContactChannelEditor({
            id: 'contact-telegram-input',
            label: 'Telegram IDs',
            newValue: newTelegramId,
            onChange: setTelegramIdsInput,
            onNewValueChange: setNewTelegramId,
            placeholder: 'Add ID and press Enter',
            values: telegramIdsInput,
          })}
        </div>
      </SimpleEditDialog>
      {unified && person && !removed ? (
        <MemberAddressDialog
          open={changingAddress}
          person={person}
          isCurrent={isCurrent === true}
          onClose={() => setChangingAddress(false)}
          onPerson={showPerson}
          onConfirmationSent={setAddressToConfirm}
          onModeChanged={identity.reload}
        />
      ) : null}
      <PersonChangeDialog
        target={personToChange}
        onClose={() => setPersonToChange(null)}
        onChanged={({ change }) => {
          if (change === 'remove') router.push(CONTROL_ROUTES.usersAndTeams.users)
          else refreshPerson()
        }}
        onOutdated={refreshPerson}
        onModeChanged={identity.reload}
      />
      {confirmDialog}
    </DetailPageShell>
  )
}
