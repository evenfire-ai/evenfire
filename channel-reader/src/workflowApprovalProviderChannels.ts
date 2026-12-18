import type {
  NotificationDeliveryClient,
  NotificationDeliveryMedium,
} from './notificationDeliveryClient'
import { logCaughtError } from './safeLog'
import type {
  ChannelAdapter,
  CommunicationChannelCRD,
  CommunicationChannelSpec,
  ProviderIdentity,
} from './types'

/**
 * One claim group: the deliveries one CommunicationChannel polls for.
 *
 * Telegram groups list the configured conversations (`providerChannelIds`).
 * A Slack or Teams group lists no conversation: it carries the channel's
 * `communicationChannelRef` and its workspace (Slack, from the bound adapter's
 * `auth.test` `team_id`) or tenant (Teams, `spec.teamsSettings.tenantId`,
 * trimmed and in lower case).
 */
export type ConfiguredProviderChannelGroup = {
  hostRef: string
  providerChannelIds: string[]
  providerWorkspaceId?: string | null
  communicationChannelNamespace: string
  communicationChannelName: string
  /** `<namespace>/<name>`; set for Slack and Teams groups. */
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

function hasTeamsChannelConfig(spec: CommunicationChannelSpec): boolean {
  if (spec.teams && spec.teams.length > 0) return true
  const settings = spec.teamsSettings
  return !!(
    settings?.tenantId?.trim() ||
    settings?.appId?.trim() ||
    settings?.appName?.trim() ||
    settings?.replyOnlyWhenMentioned !== undefined
  )
}

/**
 * One Teams claim group per Teams CommunicationChannel, with the tenant of
 * `spec.teamsSettings.tenantId` and the channel's ref, and no conversation
 * ids. A Teams channel without that tenant gets no group and one warn line.
 *
 * The tenant is sent in lower case: control-api matches the claim's tenant
 * exactly against the tenant it stored from the Microsoft activity, and a
 * tenant id is a GUID, so its letter case carries no meaning.
 */
function teamsChannelGroups(channels: CommunicationChannelCRD[]): ConfiguredProviderChannelGroup[] {
  const groups: ConfiguredProviderChannelGroup[] = []
  for (const channelCRD of channels) {
    if (!hasTeamsChannelConfig(channelCRD.spec)) continue
    const hostRef = channelCRD.spec.hostRef?.trim()
    if (!hostRef) continue
    const communicationChannelNamespace = channelCRD.namespace?.trim()
    const communicationChannelName = channelCRD.name?.trim()
    if (!communicationChannelNamespace || !communicationChannelName) continue
    const providerWorkspaceId = channelCRD.spec.teamsSettings?.tenantId?.trim().toLowerCase()
    if (!providerWorkspaceId) {
      logCaughtError(
        'warn',
        'workflow_notification_group_skipped',
        new Error('tenant id is required for workflow approval delivery'),
        {
          medium: 'teams',
          communicationChannel: `${communicationChannelNamespace}/${communicationChannelName}`,
        }
      )
      continue
    }
    groups.push({
      hostRef,
      providerChannelIds: [],
      providerWorkspaceId,
      communicationChannelNamespace,
      communicationChannelName,
      communicationChannelRef: `${communicationChannelNamespace}/${communicationChannelName}`,
    })
  }
  return groups
}

function telegramChannelGroups(
  channels: CommunicationChannelCRD[]
): ConfiguredProviderChannelGroup[] {
  const byBinding = new Map<
    string,
    {
      hostRef: string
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
    for (const group of channelCRD.spec.telegram ?? []) {
      const channelId = group.channelId?.trim()
      if (!channelId) continue
      // Keep delivery groups scoped to the owning CommunicationChannel. This is required for
      // per-channel adapter routing and access boundaries, and intentionally means chats are
      // polled separately per CommunicationChannel.
      const key = [
        'telegram',
        hostRef,
        communicationChannelNamespace,
        communicationChannelName,
      ].join('\0')
      const existing = byBinding.get(key) ?? {
        hostRef,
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
    providerChannelIds: Array.from(group.providerChannelIds),
    providerWorkspaceId: null,
    communicationChannelNamespace: group.communicationChannelNamespace,
    communicationChannelName: group.communicationChannelName,
  }))
}

export function getConfiguredProviderChannelGroups(
  medium: NotificationDeliveryMedium,
  channels: CommunicationChannelCRD[]
): ConfiguredProviderChannelGroup[] {
  if (medium === 'slack') return slackChannelGroups(channels)
  if (medium === 'teams') return teamsChannelGroups(channels)
  return telegramChannelGroups(channels)
}

/** The claim a poll target sends; the poll adds the `limit` it reads at poll time. */
export type NotificationPollClaim = Omit<
  Parameters<NotificationDeliveryClient['fetchDeliveries']>[0],
  'limit'
>

/**
 * One (medium, CommunicationChannel) the reader claims workflow approval
 * deliveries for, with the adapter bound to that channel and the claim built
 * from it.
 */
export type NotificationPollTarget = {
  medium: NotificationDeliveryMedium
  adapter: ChannelAdapter
  hostRef: string
  channelRef: { namespace: string; name: string }
  claim: NotificationPollClaim
}

/**
 * The poll targets of the configured channels, in poll order (telegram, slack,
 * teams; channel order within a medium). Only the adapter bound to a channel
 * may poll it: the bot that posts the channel's deliveries must be the
 * channel's own, and a Slack claim also takes its workspace from that adapter.
 * The medium's default adapter belongs to another channel and is never used.
 *
 * A configured group without a bound adapter, or a Slack group whose adapter
 * has no `auth.test` team, gets no target and one warn line per build. Its
 * deliveries stay queued until a later build gives the channel its adapter.
 */
export function buildNotificationPollTargets(
  channels: CommunicationChannelCRD[],
  boundAdapterFor: (
    medium: NotificationDeliveryMedium,
    channelRef: { namespace: string; name: string }
  ) => ChannelAdapter | undefined
): NotificationPollTarget[] {
  const targets: NotificationPollTarget[] = []
  for (const medium of ['telegram', 'slack', 'teams'] as const) {
    for (const group of getConfiguredProviderChannelGroups(medium, channels)) {
      const channelRef = {
        namespace: group.communicationChannelNamespace,
        name: group.communicationChannelName,
      }
      const communicationChannel = `${channelRef.namespace}/${channelRef.name}`
      const adapter = boundAdapterFor(medium, channelRef)
      if (!adapter) {
        logCaughtError(
          'warn',
          'workflow_notification_group_skipped',
          new Error('CommunicationChannel has no initialized adapter of its own'),
          { medium, communicationChannel }
        )
        continue
      }
      if (medium === 'slack') {
        // A Slack group claims by the channel's ref in the workspace its own
        // bot token belongs to (auth.test team_id), never spec.slack[].workspaceId.
        const teamId = adapter.connectedTeamId?.()?.trim()
        if (!teamId) {
          logCaughtError(
            'warn',
            'workflow_notification_group_skipped',
            new Error('Slack adapter has no auth.test team_id'),
            { medium, communicationChannel }
          )
          continue
        }
        targets.push({
          medium,
          adapter,
          hostRef: group.hostRef,
          channelRef,
          claim: {
            medium,
            providerChannelIds: [],
            providerWorkspaceId: teamId,
            communicationChannelRef: communicationChannel,
            hostRef: group.hostRef,
          },
        })
        continue
      }
      if (medium === 'teams') {
        // A Teams group claims by the channel's ref and the tenant of its
        // CommunicationChannel, with no conversation ids.
        targets.push({
          medium,
          adapter,
          hostRef: group.hostRef,
          channelRef,
          claim: {
            medium,
            providerChannelIds: [],
            providerWorkspaceId: group.providerWorkspaceId,
            communicationChannelRef: communicationChannel,
            hostRef: group.hostRef,
          },
        })
        continue
      }
      targets.push({
        medium,
        adapter,
        hostRef: group.hostRef,
        channelRef,
        claim: {
          medium,
          providerChannelIds: group.providerChannelIds,
          providerWorkspaceId: group.providerWorkspaceId,
          hostRef: group.hostRef,
        },
      })
    }
  }
  return targets
}
