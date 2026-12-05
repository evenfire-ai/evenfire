import type { NotificationDeliveryMedium } from './notificationDeliveryClient'
import { logCaughtError } from './safeLog'
import type { CommunicationChannelCRD, CommunicationChannelSpec, ProviderIdentity } from './types'

/**
 * One claim group: the deliveries one CommunicationChannel polls for.
 *
 * Telegram and Teams groups list the configured conversations
 * (`providerChannelIds`) and, for Teams, the tenant. A Slack group lists no
 * conversation: it carries the channel's `communicationChannelRef`, and the
 * coordinator adds the workspace from the channel's own Slack adapter
 * (`auth.test` `team_id`) when it polls.
 */
export type ConfiguredProviderChannelGroup = {
  hostRef: string
  providerChannelIds: string[]
  providerWorkspaceId?: string | null
  communicationChannelNamespace: string
  communicationChannelName: string
  /** `<namespace>/<name>`; set for Slack groups only. */
  communicationChannelRef?: string
}

/**
 * Whether a CommunicationChannel runs a Slack adapter: it has `spec.slack[]`
 * entries, or Slack settings with a workspace or bot handle. channel-reader
 * starts a Slack adapter for exactly these channels.
 */
export function hasSlackChannelConfig(spec: CommunicationChannelSpec): boolean {
  if (spec.slack && spec.slack.length > 0) return true
  const settings = spec.slackSettings
  return !!(settings?.workspaceId?.trim() || settings?.botHandle?.trim())
}

/**
 * One Slack claim group per Slack CommunicationChannel. The claim matches the
 * approver through their identity in the workspace and the bot through the
 * binding's CommunicationChannel ref, so `spec.slack[]` (conversations and
 * the stored `workspaceId`) plays no part.
 */
function slackChannelGroups(channels: CommunicationChannelCRD[]): ConfiguredProviderChannelGroup[] {
  const groups: ConfiguredProviderChannelGroup[] = []
  for (const channelCRD of channels) {
    const hostRef = channelCRD.spec.hostRef?.trim()
    if (!hostRef) continue
    const communicationChannelNamespace = channelCRD.namespace?.trim()
    const communicationChannelName = channelCRD.name?.trim()
    if (!communicationChannelNamespace || !communicationChannelName) continue
    if (!hasSlackChannelConfig(channelCRD.spec)) continue
    groups.push({
      hostRef,
      providerChannelIds: [],
      providerWorkspaceId: null,
      communicationChannelNamespace,
      communicationChannelName,
      communicationChannelRef: `${communicationChannelNamespace}/${communicationChannelName}`,
    })
  }
  return groups
}

export function hostRefForProviderIdentity(
  identity: ProviderIdentity,
  channels: CommunicationChannelCRD[]
): string | null {
  const targetHostRef = identity.providerTarget?.hostRef?.trim()
  if (targetHostRef) return targetHostRef

  for (const channelCRD of channels) {
    const hostRef = channelCRD.spec.hostRef?.trim()
    if (!hostRef) continue
    if (identity.medium === 'telegram') {
      const group = channelCRD.spec.telegram?.find(
        item => item.channelId === identity.providerChannelId
      )
      if (group) return hostRef
    }
    if (identity.medium === 'slack') {
      const group = channelCRD.spec.slack?.find(
        item =>
          item.channelId === identity.providerChannelId &&
          item.workspaceId === identity.providerWorkspaceId
      )
      if (group) return hostRef
    }
    if (identity.medium === 'teams') {
      const group = channelCRD.spec.teams?.find(
        item =>
          item.channelId === identity.providerChannelId &&
          item.tenantId === identity.providerWorkspaceId
      )
      if (group) return hostRef
    }
  }
  return null
}

export function getConfiguredProviderChannelGroups(
  medium: NotificationDeliveryMedium,
  channels: CommunicationChannelCRD[]
): ConfiguredProviderChannelGroup[] {
  if (medium === 'slack') return slackChannelGroups(channels)
  const byBinding = new Map<
    string,
    {
      hostRef: string
      providerWorkspaceId?: string | null
      communicationChannelNamespace: string
      communicationChannelName: string
      providerChannelIds: Set<string>
    }
  >()
  for (const channelCRD of channels) {
    const hostRef = channelCRD.spec.hostRef?.trim()
    if (!hostRef) continue
    const communicationChannelNamespace = channelCRD.namespace?.trim()
    const communicationChannelName = channelCRD.name?.trim()
    if (!communicationChannelNamespace || !communicationChannelName) continue
    const groups = medium === 'telegram' ? channelCRD.spec.telegram : channelCRD.spec.teams
    for (const group of groups ?? []) {
      const channelId = group.channelId?.trim()
      if (!channelId) continue
      const providerWorkspaceId =
        medium === 'teams' && 'tenantId' in group && typeof group.tenantId === 'string'
          ? group.tenantId.trim()
          : null
      if (medium === 'teams' && !providerWorkspaceId) {
        logCaughtError(
          'warn',
          'workflow_notification_group_skipped',
          new Error('tenant id is required for workflow approval delivery'),
          {
            medium,
            communicationChannel: `${communicationChannelNamespace}/${communicationChannelName}`,
            providerChannelId: channelId,
          }
        )
        continue
      }
      // Keep delivery groups scoped to the owning CommunicationChannel. This is required for
      // per-channel adapter routing and access boundaries, and intentionally means Teams CCs
      // in the same tenant are polled separately instead of merged by tenant only.
      const key = [
        medium,
        hostRef,
        providerWorkspaceId ?? '',
        communicationChannelNamespace,
        communicationChannelName,
      ].join('\0')
      const existing = byBinding.get(key) ?? {
        hostRef,
        providerWorkspaceId,
        communicationChannelNamespace,
        communicationChannelName,
        providerChannelIds: new Set<string>(),
      }
      existing.providerChannelIds.add(channelId)
      byBinding.set(key, existing)
    }
  }
  return Array.from(byBinding.values()).map(group => ({
    hostRef: group.hostRef,
    providerWorkspaceId: group.providerWorkspaceId,
    communicationChannelNamespace: group.communicationChannelNamespace,
    communicationChannelName: group.communicationChannelName,
    providerChannelIds: Array.from(group.providerChannelIds),
  }))
}
