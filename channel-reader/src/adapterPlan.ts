/**
 * The adapters a channel set needs, computed without touching any of them.
 *
 * `planAdapters` is the one grouping rule: which channels share an adapter, the
 * key of that adapter and the arguments of its `connect`. Two plans are compared
 * to tell a channel change that needs other connections from one that does not.
 *
 * A plan holds credentials. Compare it in memory; never log it or serialize it.
 */
import { isDeepStrictEqual } from 'node:util'
import type { ResolvedCredentials } from './credentials'
import type {
  AdapterCredentials,
  ChannelAdapter,
  CommunicationChannelCRD,
  CommunicationChannelSpec,
  ProviderTargetIdentity,
} from './types'

type ChannelType = ChannelAdapter['channelType']

export interface PlannedAdapter {
  /** `<medium>:<namespace>/<name of the first channel, by name, of the group>`, or `email`. */
  key: string
  channelType: ChannelType
  /** The arguments of `connect`. */
  connect: AdapterCredentials
  /** The channels routed to this adapter. */
  channels: CommunicationChannelCRD[]
  /** The chats the channels of a Telegram adapter list; empty for every other medium. */
  telegramChatIds: string[]
}

export interface AdapterPlan {
  /** In the order the adapters are built: Telegram, email, Slack, Teams. */
  adapters: PlannedAdapter[]
  /** The key of the medium's first adapter. A medium without an adapter has no entry. */
  defaultKeys: Map<ChannelType, string>
  /** How many channels need an adapter of each medium, with or without credentials. */
  channelCounts: Record<ChannelType, number>
  /**
   * Email has one adapter. Set when its channels resolve different user names:
   * the channel whose credentials are used and the names of the others.
   */
  emailCredentialConflict: { used: string; ignored: string[] } | null
}

export function providerTargetFromChannel(
  channelCRD: CommunicationChannelCRD
): ProviderTargetIdentity | null {
  const hostRef = channelCRD.spec.hostRef?.trim()
  const communicationChannelName = channelCRD.name?.trim()
  const communicationChannelNamespace = channelCRD.namespace?.trim()
  if (!hostRef || !communicationChannelName || !communicationChannelNamespace) return null
  return { hostRef, communicationChannelNamespace, communicationChannelName }
}

export function hasSlackChannelConfig(spec: CommunicationChannelSpec): boolean {
  if (spec.slack && spec.slack.length > 0) return true
  const settings = spec.slackSettings
  return !!(settings?.workspaceId?.trim() || settings?.botHandle?.trim())
}

export function hasTeamsChannelConfig(spec: CommunicationChannelSpec): boolean {
  if (spec.teams && spec.teams.length > 0) return true
  const settings = spec.teamsSettings
  return !!(
    settings?.tenantId?.trim() ||
    settings?.appId?.trim() ||
    settings?.appName?.trim() ||
    settings?.replyOnlyWhenMentioned !== undefined
  )
}

/** The channels of a set that need an adapter of each medium. */
export function channelsByAdapterMedium(
  channels: CommunicationChannelCRD[]
): Record<ChannelType, CommunicationChannelCRD[]> {
  return {
    telegram: channels.filter(
      c =>
        (c.spec.telegram && c.spec.telegram.length > 0) ||
        (c.spec.telegramSettings &&
          typeof c.spec.telegramSettings === 'object' &&
          !Array.isArray(c.spec.telegramSettings))
    ),
    email: channels.filter(c => c.spec.email && c.spec.email.length > 0),
    slack: channels.filter(c => hasSlackChannelConfig(c.spec)),
    teams: channels.filter(c => hasTeamsChannelConfig(c.spec)),
  }
}

type CredentialedChannel<T> = { cc: CommunicationChannelCRD; credential: T }

/** The channels whose credential `pick` finds, ordered by channel name. */
function credentialedChannels<T>(
  channels: CommunicationChannelCRD[],
  pick: (cc: CommunicationChannelCRD) => T | undefined
): CredentialedChannel<T>[] {
  const entries: CredentialedChannel<T>[] = []
  for (const cc of channels) {
    const credential = pick(cc)
    if (credential) entries.push({ cc, credential })
  }
  return entries.sort((a, b) => a.cc.name.localeCompare(b.cc.name, 'en'))
}

/** One group per distinct credential, in the order of the group's first channel. */
function groupByCredential<T>(
  entries: CredentialedChannel<T>[],
  identity: (credential: T) => string
): { credential: T; channels: CommunicationChannelCRD[] }[] {
  const groups = new Map<string, { credential: T; channels: CommunicationChannelCRD[] }>()
  for (const { cc, credential } of entries) {
    const key = identity(credential)
    const group = groups.get(key)
    if (group) group.channels.push(cc)
    else groups.set(key, { credential, channels: [cc] })
  }
  return [...groups.values()]
}

function groupAdapterKey(channelType: ChannelType, channels: CommunicationChannelCRD[]): string {
  const source = channels[0]!
  return `${channelType}:${source.namespace}/${source.name}`
}

function providerTargetsOf(
  channels: CommunicationChannelCRD[]
): Pick<AdapterCredentials, 'providerTarget' | 'providerTargets'> {
  return {
    providerTarget: providerTargetFromChannel(channels[0]!) ?? undefined,
    providerTargets: channels
      .map(cc => providerTargetFromChannel(cc))
      .filter((target): target is ProviderTargetIdentity => target !== null),
  }
}

function telegramChatIdsOf(channels: CommunicationChannelCRD[]): string[] {
  const chatIds = channels.flatMap(cc =>
    (cc.spec.telegram ?? []).map(group => String(group.channelId || '').trim())
  )
  return [...new Set(chatIds.filter(Boolean))]
}

function teamsServiceUrlsOf(channels: CommunicationChannelCRD[]): Map<string, string> {
  const serviceUrls = new Map<string, string>()
  for (const cc of channels) {
    for (const group of cc.spec.teams ?? []) {
      const conversationId = group.channelId?.trim()
      const serviceUrl = group.serviceUrl?.trim()
      if (conversationId && serviceUrl) serviceUrls.set(conversationId, serviceUrl)
    }
  }
  return serviceUrls
}

/**
 * The plan of a channel set whose channels passed
 * `validateCommunicationChannelConfig`. `resolved` holds the credentials by
 * CommunicationChannel name. A Telegram, Slack or Teams channel without its
 * credential gets no adapter of that medium and no route.
 */
export function planAdapters(
  channels: CommunicationChannelCRD[],
  resolved: ReadonlyMap<string, ResolvedCredentials>
): AdapterPlan {
  const byMedium = channelsByAdapterMedium(channels)
  const adapters: PlannedAdapter[] = []

  const telegramGroups = groupByCredential(
    credentialedChannels(byMedium.telegram, cc => resolved.get(cc.name)?.telegramBotToken),
    token => token
  )
  for (const { credential: telegramBotToken, channels: group } of telegramGroups) {
    adapters.push({
      key: groupAdapterKey('telegram', group),
      channelType: 'telegram',
      connect: { telegramBotToken, ...providerTargetsOf(group) },
      channels: group,
      telegramChatIds: telegramChatIdsOf(group),
    })
  }

  // One adapter serves every email channel, also one without credentials of its
  // own. The first channel by name that resolves a user name gives the credentials.
  const withEmailUser = credentialedChannels(byMedium.email, cc => {
    const credentials = resolved.get(cc.name)
    return credentials?.emailUsername ? credentials : undefined
  })
  const emailSource = withEmailUser[0]
  if (emailSource?.credential.emailUsername && emailSource.credential.emailPassword) {
    adapters.push({
      key: 'email',
      channelType: 'email',
      connect: {
        emailUsername: emailSource.credential.emailUsername,
        emailPassword: emailSource.credential.emailPassword,
      },
      channels: byMedium.email,
      telegramChatIds: [],
    })
  }
  const emailUserNames = new Set(withEmailUser.map(entry => entry.credential.emailUsername))

  const slackGroups = groupByCredential(
    credentialedChannels(byMedium.slack, cc => resolved.get(cc.name)?.slackBotToken),
    token => token
  )
  for (const { credential: slackBotToken, channels: group } of slackGroups) {
    adapters.push({
      key: groupAdapterKey('slack', group),
      channelType: 'slack',
      connect: { slackBotToken, ...providerTargetsOf(group) },
      channels: group,
      telegramChatIds: [],
    })
  }

  const teamsGroups = groupByCredential(
    credentialedChannels(byMedium.teams, cc => {
      const appId = cc.spec.teamsSettings?.appId?.trim()
      const tenantId = cc.spec.teamsSettings?.tenantId?.trim()
      const password = resolved.get(cc.name)?.teamsAppPassword
      return appId && tenantId && password ? { appId, tenantId, password } : undefined
    }),
    ({ appId, tenantId, password }) => `${tenantId}\0${appId}\0${password}`
  )
  for (const { credential, channels: group } of teamsGroups) {
    adapters.push({
      key: groupAdapterKey('teams', group),
      channelType: 'teams',
      connect: {
        teamsAppId: credential.appId,
        teamsTenantId: credential.tenantId,
        teamsAppPassword: credential.password,
        teamsServiceUrlsByConversationId: teamsServiceUrlsOf(group),
        ...providerTargetsOf(group),
      },
      channels: group,
      telegramChatIds: [],
    })
  }

  const defaultKeys = new Map<ChannelType, string>()
  for (const { channelType, key } of adapters) {
    if (!defaultKeys.has(channelType)) defaultKeys.set(channelType, key)
  }

  return {
    adapters,
    defaultKeys,
    channelCounts: {
      telegram: byMedium.telegram.length,
      email: byMedium.email.length,
      slack: byMedium.slack.length,
      teams: byMedium.teams.length,
    },
    emailCredentialConflict:
      emailSource && emailUserNames.size > 1
        ? {
            used: emailSource.cc.name,
            ignored: withEmailUser.slice(1).map(entry => entry.cc.name),
          }
        : null,
  }
}

/**
 * Whether the adapters built from `applied` already serve `candidate`: the same
 * keys and, for each key, equal `connect` arguments. Provider targets are
 * compared in order and Teams service URLs as a map. Channels, chats and
 * default keys are not compared: they change without a new connection.
 */
export function adapterPlansEqual(applied: AdapterPlan, candidate: AdapterPlan): boolean {
  if (applied.adapters.length !== candidate.adapters.length) return false
  const appliedByKey = new Map(applied.adapters.map(planned => [planned.key, planned.connect]))
  return candidate.adapters.every(
    ({ key, connect }) => appliedByKey.has(key) && isDeepStrictEqual(appliedByKey.get(key), connect)
  )
}

/**
 * Per Telegram adapter of `applied` that `candidate` keeps, the chats its
 * channels listed and no longer list. A chat that moved to another channel of
 * the same adapter is not dropped. An adapter that loses no chat has no entry.
 */
export function telegramChatsToDrop(
  applied: AdapterPlan,
  candidate: AdapterPlan
): Map<string, string[]> {
  const listed = new Map(
    candidate.adapters.map(planned => [planned.key, new Set(planned.telegramChatIds)])
  )
  const dropped = new Map<string, string[]>()
  for (const { key, telegramChatIds } of applied.adapters) {
    const kept = listed.get(key)
    if (!kept) continue
    const left = telegramChatIds.filter(chatId => !kept.has(chatId))
    if (left.length > 0) dropped.set(key, left)
  }
  return dropped
}
