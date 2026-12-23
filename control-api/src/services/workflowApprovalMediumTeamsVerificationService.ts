import { isDeepStrictEqual } from 'node:util'
import type { K8sGateway } from '../k8s.js'
import { decodeTeamsTargetId, encodeTeamsTargetId } from '../utils/teamsTargetId.js'
import {
  checkCommunicationChannelAccess,
  loadCommunicationChannelAccessSubject,
} from './communicationChannelAccess.js'
import { readCommunicationChannelOrNull } from './communicationChannelReader.js'
import { getUserAgents } from './directory/index.js'
import type { VerifiedMediumAccount } from './workflowApprovalMediumIdentityService.js'
import {
  type TargetAssociationRefusal,
  targetAssociationRefusal,
} from './workflowApprovalMediumTargetAssociationCheck.js'

export type CommunicationChannelResource = {
  metadata?: {
    annotations?: Record<string, string>
    name?: string
    namespace?: string
  }
  spec?: {
    access?: unknown
    credentialsSecretRef?: { name?: string }
    hostRef?: unknown
    teams?: unknown
    teamsSettings?: unknown
  }
}

type TeamsGroup = {
  channelId?: string
  tenantId?: string
  serviceUrl?: string
  conversationType?: string
  teamId?: string
  teamsChannelId?: string
  userIds?: string[]
  title?: string
  confirmedByUserId?: string
  confirmedAt?: string
  replyInThreads?: boolean
}

export type TeamsApprovalTarget = {
  id: string
  medium: 'teams'
  agentName: string
  channelName: string
  channelNamespace: string
  botLabel: string
  botUsername: string | null
  botDeepLink: string | null
  providerWorkspaceId: string | null
  replyOnlyWhenMentioned: boolean
  status: 'ready'
}

export type TeamsIdentity = {
  providerUserId: string
  providerWorkspaceId: string
  providerChannelId: string
  providerChannelType?: string | null
  providerChannelTitle?: string | null
  providerTeamId?: string | null
  providerTeamsChannelId?: string | null
  serviceUrl?: string | null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function optionalString(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const normalized = String(value).trim()
  return normalized ? normalized : null
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const items: string[] = []
  for (const raw of value) {
    const normalized = String(raw ?? '').trim()
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    items.push(normalized)
  }
  return items
}

function normalizeTeamsGroups(value: unknown): TeamsGroup[] {
  if (!Array.isArray(value)) return []
  return value
    .map(group => (group && typeof group === 'object' ? (group as TeamsGroup) : null))
    .filter((group): group is TeamsGroup => !!group)
}

function teamsSettings(channel: CommunicationChannelResource): Record<string, unknown> {
  return channel.spec?.teamsSettings &&
    typeof channel.spec.teamsSettings === 'object' &&
    !Array.isArray(channel.spec.teamsSettings)
    ? (channel.spec.teamsSettings as Record<string, unknown>)
    : {}
}

function hasTeamsProviderEnabled(channel: CommunicationChannelResource): boolean {
  if (normalizeTeamsGroups(channel.spec?.teams).length > 0) return true
  const settings = teamsSettings(channel)
  return ['appName', 'appId', 'tenantId', 'replyOnlyWhenMentioned'].some(
    key => settings[key] !== undefined
  )
}

function appNameForChannel(channel: CommunicationChannelResource): string | null {
  const raw = optionalString(
    teamsSettings(channel).appName ?? channel.metadata?.annotations?.['clerum.io/teams-app-name']
  )
  return raw || null
}

export type TeamsChannelProjection = {
  target: TeamsApprovalTarget
  appId: string
  tenantId: string
  secretName: string
}

function projectChannel(channel: CommunicationChannelResource): TeamsChannelProjection | null {
  const name = optionalString(channel.metadata?.name)
  const namespace = optionalString(channel.metadata?.namespace)
  const hostRef = optionalString(channel.spec?.hostRef)
  const credentialName = optionalString(channel.spec?.credentialsSecretRef?.name)
  const settings = teamsSettings(channel)
  const appName = appNameForChannel(channel)
  const appId = optionalString(settings.appId)
  const tenantId = optionalString(settings.tenantId)
  if (
    !name ||
    !namespace ||
    !hostRef ||
    !credentialName ||
    !hasTeamsProviderEnabled(channel) ||
    !appName ||
    !appId ||
    !tenantId
  ) {
    return null
  }
  if (!UUID_RE.test(appId) || !UUID_RE.test(tenantId)) return null
  return {
    target: {
      id: encodeTeamsTargetId(namespace, name),
      medium: 'teams',
      agentName: hostRef,
      channelName: name,
      channelNamespace: namespace,
      botLabel: appName,
      botUsername: null,
      botDeepLink: null,
      providerWorkspaceId: tenantId,
      replyOnlyWhenMentioned: settings.replyOnlyWhenMentioned === true,
      status: 'ready',
    },
    appId,
    tenantId,
    secretName: credentialName,
  }
}

function projectTarget(channel: CommunicationChannelResource): TeamsApprovalTarget | null {
  return projectChannel(channel)?.target ?? null
}

/**
 * The Teams projection of a channel, with the app credentials its member
 * lookup reads. Null when the channel has no ready Teams projection.
 */
export function projectTeamsChannel(
  channel: CommunicationChannelResource
): TeamsChannelProjection | null {
  return projectChannel(channel)
}

export async function listTeamsApprovalTargets(params: {
  gateway: K8sGateway
  userId: string
}): Promise<{ items: TeamsApprovalTarget[] }> {
  const subject = await loadCommunicationChannelAccessSubject(params.userId)
  if (subject.agentNames.size === 0) return { items: [] }
  const channels = (await params.gateway.listResource(
    'communicationchannels',
    '*'
  )) as CommunicationChannelResource[]
  const items = channels
    .flatMap(channel => {
      const target = projectTarget(channel)
      if (
        !target ||
        checkCommunicationChannelAccess(channel.spec, subject, {
          medium: 'teams',
          providerScopeId: target.providerWorkspaceId,
        }) !== null
      ) {
        return []
      }
      return [target]
    })
    .sort(
      (a, b) =>
        a.agentName.localeCompare(b.agentName) ||
        a.channelNamespace.localeCompare(b.channelNamespace) ||
        a.channelName.localeCompare(b.channelName)
    )
  return { items }
}

export async function resolveTeamsProviderEventTarget(params: {
  gateway: K8sGateway
  userId: string
  targetId: string
}): Promise<TeamsApprovalTarget> {
  const decoded = decodeTeamsTargetId(params.targetId)
  const channel = (await params.gateway.getResource(
    'communicationchannels',
    decoded.name,
    decoded.namespace
  )) as CommunicationChannelResource
  const target = projectTarget(channel)
  if (!target) throw new Error('teams_target_not_ready')
  const subject = await loadCommunicationChannelAccessSubject(params.userId)
  if (
    checkCommunicationChannelAccess(channel.spec, subject, {
      medium: 'teams',
      providerScopeId: target.providerWorkspaceId,
    }) !== null
  ) {
    throw new Error('teams_target_not_found')
  }
  if (target.id !== params.targetId) throw new Error('teams_target_not_found')
  return target
}

export async function resolveTeamsCommunicationChannelTarget(params: {
  gateway: K8sGateway
  userId: string
  channelName: string
  channelNamespace: string
}): Promise<TeamsApprovalTarget> {
  const channel = (await params.gateway.getResource(
    'communicationchannels',
    params.channelName,
    params.channelNamespace
  )) as CommunicationChannelResource
  const target = projectTarget(channel)
  if (!target) throw new Error('teams_target_not_ready')
  const subject = await loadCommunicationChannelAccessSubject(params.userId)
  if (
    checkCommunicationChannelAccess(channel.spec, subject, {
      medium: 'teams',
      providerScopeId: target.providerWorkspaceId,
    }) !== null
  ) {
    throw new Error('teams_target_not_found')
  }
  return target
}

/**
 * Teams access check for the shared external-channel functions, with the
 * contract of `userCanAccessSlackCommunicationChannel`: a missing channel
 * (Kubernetes 404) is false, every other read error propagates, a channel
 * without a Teams projection is false, and the person must pass
 * `checkCommunicationChannelAccess`.
 * This is not the code-confirm validator: it never throws `teams_target_*`.
 */
export async function userCanAccessTeamsCommunicationChannel(params: {
  gateway: K8sGateway
  userId: string
  hostRef: string
  channelName: string
  channelNamespace: string
  providerScopeId: string | null
}): Promise<boolean> {
  const channel = await readCommunicationChannelOrNull<CommunicationChannelResource>({
    gateway: params.gateway,
    channelName: params.channelName,
    channelNamespace: params.channelNamespace,
  })
  if (!channel) return false
  const target = projectTarget(channel)
  if (!target || target.agentName !== params.hostRef) return false
  const subject = await loadCommunicationChannelAccessSubject(params.userId)
  return (
    checkCommunicationChannelAccess(channel.spec, subject, {
      medium: 'teams',
      providerScopeId: params.providerScopeId,
    }) === null
  )
}

/**
 * Stores the confirmed conversation on the channel. `confirmedAt` is the date of
 * the first confirmation: a later one keeps it, and writes nothing when it would
 * change nothing else, because every write reaches the watchers of the channel.
 * A channel that no longer takes this confirmation is not written, and the
 * reason is returned.
 */
export async function addTeamsTargetAssociation(
  gateway: K8sGateway,
  target: TeamsApprovalTarget,
  identity: TeamsIdentity & { userId: string }
): Promise<TargetAssociationRefusal | null> {
  if (target.providerWorkspaceId && identity.providerWorkspaceId !== target.providerWorkspaceId) {
    throw new Error('teams_tenant_mismatch')
  }
  const confirmedAt = new Date().toISOString()
  let refusal: TargetAssociationRefusal | null = null
  await gateway.mutateResource(
    'communicationchannels',
    target.channelName,
    async current => {
      refusal = null
      const spec = {
        ...(current.spec ?? {}),
      } as Record<string, unknown>
      const settings =
        spec.teamsSettings &&
        typeof spec.teamsSettings === 'object' &&
        !Array.isArray(spec.teamsSettings)
          ? (spec.teamsSettings as Record<string, unknown>)
          : {}
      const groups = normalizeTeamsGroups(spec.teams)
      const nextGroups = [...groups]
      const existingIndex = nextGroups.findIndex(
        group =>
          group.channelId === identity.providerChannelId &&
          group.tenantId === identity.providerWorkspaceId
      )
      const existing = existingIndex >= 0 ? nextGroups[existingIndex]! : null
      const userIds = new Set(normalizeStringArray(existing?.userIds))
      userIds.add(identity.providerUserId)
      // A conversation keeps its stored choice; a new one replies in the thread.
      const replyInThreads =
        typeof existing?.replyInThreads === 'boolean' ? existing.replyInThreads : true
      const nextGroup: TeamsGroup = {
        ...(existing ?? {}),
        channelId: identity.providerChannelId,
        tenantId: identity.providerWorkspaceId,
        ...(identity.serviceUrl ? { serviceUrl: identity.serviceUrl } : {}),
        ...(identity.providerChannelType ? { conversationType: identity.providerChannelType } : {}),
        ...(identity.providerTeamId ? { teamId: identity.providerTeamId } : {}),
        ...(identity.providerTeamsChannelId
          ? { teamsChannelId: identity.providerTeamsChannelId }
          : {}),
        ...(identity.providerChannelTitle ? { title: identity.providerChannelTitle } : {}),
        userIds: [...userIds],
        confirmedByUserId: identity.userId,
        confirmedAt: existing?.confirmedAt ?? confirmedAt,
        replyInThreads,
      }
      const nextSettings = {
        ...settings,
        tenantId: optionalString(settings.tenantId) ?? identity.providerWorkspaceId,
      }
      if (
        existing &&
        isDeepStrictEqual(
          { ...nextGroup, confirmedAt: undefined },
          { ...existing, confirmedAt: undefined }
        ) &&
        isDeepStrictEqual(nextSettings, settings)
      ) {
        return null
      }
      refusal = await targetAssociationRefusal({
        spec: current.spec,
        target: projectTarget(current),
        checkedTarget: target,
        userId: identity.userId,
        receiving: { medium: 'teams', providerScopeId: identity.providerWorkspaceId },
      })
      if (refusal) return null
      if (existingIndex >= 0) {
        nextGroups[existingIndex] = nextGroup
      } else {
        nextGroups.push(nextGroup)
      }
      return {
        spec: {
          ...spec,
          teamsSettings: nextSettings,
          teams: nextGroups,
        },
      }
    },
    target.channelNamespace
  )
  return refusal
}

export async function removeTeamsAssociations(params: {
  gateway: K8sGateway
  userId: string
  providerUserId: string
  providerWorkspaceId: string | null
  providerChannelId: string
}): Promise<void> {
  const allowed = new Set((await getUserAgents(params.userId)).agentNames)
  const channels = (await params.gateway.listResource(
    'communicationchannels',
    '*'
  )) as CommunicationChannelResource[]
  for (const channel of channels) {
    const name = optionalString(channel.metadata?.name)
    const namespace = optionalString(channel.metadata?.namespace)
    const hostRef = optionalString(channel.spec?.hostRef)
    if (!name || !namespace || !hostRef || !allowed.has(hostRef)) continue
    await params.gateway.mutateResource(
      'communicationchannels',
      name,
      current => {
        const spec = current.spec ?? {}
        const currentHostRef = optionalString(spec.hostRef)
        if (!currentHostRef || !allowed.has(currentHostRef)) return null
        const groups = normalizeTeamsGroups(spec.teams)
        let changed = false
        const next = groups
          .map(group => {
            if (optionalString(group.channelId) !== params.providerChannelId) return group
            if (
              params.providerWorkspaceId &&
              optionalString(group.tenantId) !== params.providerWorkspaceId
            ) {
              return group
            }
            const userIds = (group.userIds ?? []).filter(id => id !== params.providerUserId)
            if (userIds.length !== (group.userIds ?? []).length) changed = true
            return userIds.length > 0 ? { ...group, userIds } : null
          })
          .filter((group): group is TeamsGroup => !!group)
        return changed ? { spec: { ...spec, teams: next } } : null
      },
      namespace
    )
  }
}

/**
 * The Profile targets of each Teams account: the target of the account's
 * External channel (`communication_channel_ref`), when the person can still
 * access it. The list comes from the channel and the person's access, not from
 * `spec.teams[].userIds`; a deleted or inaccessible channel leaves no target.
 */
export async function attachTeamsTargetsToAccounts(
  gateway: K8sGateway,
  userId: string,
  accounts: VerifiedMediumAccount[]
): Promise<Array<VerifiedMediumAccount & { targets?: TeamsApprovalTarget[] }>> {
  const targets = await listTeamsApprovalTargets({ gateway, userId })
  const targetByName = new Map(
    targets.items.map(target => [`${target.channelNamespace}/${target.channelName}`, target])
  )
  return accounts.map(account => {
    if (
      account.medium !== 'teams' ||
      !account.providerChannelId ||
      !account.providerWorkspaceId ||
      account.disabledAt
    ) {
      return account.medium === 'teams' ? { ...account, targets: [] } : account
    }
    const target = account.communicationChannelRef
      ? targetByName.get(account.communicationChannelRef)
      : undefined
    return {
      ...account,
      targets: target ? [target] : [],
    }
  })
}
