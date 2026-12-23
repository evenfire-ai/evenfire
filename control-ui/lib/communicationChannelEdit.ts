import type { StoredChannelAccess } from './communicationChannelAccess'
import type { CommunicationChannelProvider } from './communicationChannelProviders'
import type { CommunicationChannelGroup, CommunicationChannelItem } from './communicationChannels'

/**
 * Every field of the edit page except the agent and who can talk to it, which
 * `ChannelAccessState` holds with its own loaded copy.
 */
export type CommunicationChannelDraftState = {
  credentialsSecretRef?: { name: string }
  /**
   * Carried through untouched. The edit page has no email controls, but the
   * save is a full-spec PUT and control-api preserves only
   * `credentialsSecretRef`, so a field the draft drops is deleted from the CR.
   * Before this was carried, opening an email-backed channel and saving an
   * unrelated change silently stopped the inbox being polled (#386).
   */
  email: CommunicationChannelGroup[]
  /**
   * The stored `spec.slack`, carried through untouched like `email`: the page
   * does not show it, and it does not make the channel a Slack channel.
   */
  slack: CommunicationChannelGroup[]
  slackBotHandle: string
  /**
   * True when `slackBotHandle` was seeded from the `clerum.io/slack-bot-label`
   * annotation rather than from `spec.slackSettings` or from typing. Absent
   * means "not from the annotation": a hand-built draft has no annotation
   * history, and anything the operator types clears the flag.
   */
  slackBotHandleFromAnnotation?: boolean
  /**
   * True when the loaded spec already carried Slack settings: `slackSettings`
   * is an object holding `workspaceId`, `botHandle`, `replyOnlyWhenMentioned`
   * or `replyInThreads`. control-api counts such a channel as a Slack channel
   * (`hasSlackProviderEnabled`), so the annotation-seeded handle is its Slack
   * App Name, not a leftover label. Required, so a hand-built draft has to say.
   */
  slackSettingsPersisted: boolean
  /**
   * The stored `slackSettings.replyOnlyWhenMentioned`, carried raw. The page has
   * no control for it and no Slack consumer of this release reads it, but the
   * save is a full-spec PUT, so a value the draft drops is deleted from the CR.
   * Unset stays unset.
   */
  slackReplyOnlyWhenMentioned?: boolean
  slackReplyInThreads: boolean
  /**
   * `slackSettings.readableExternalBots` as the operator edits it: one line of
   * the input per entry, kept raw so typing is never rewritten. A save sends
   * `slackReadableExternalBotIds` of it. Loaded from the spec, it holds the
   * stored list, so a save that does not touch it writes the same list back.
   */
  slackReadableExternalBots: string[]
  slackWorkspaceId: string
  teams: CommunicationChannelGroup[]
  teamsAppName: string
  /**
   * True when `teamsAppName` was seeded from the `clerum.io/teams-app-name`
   * annotation rather than from `spec.teamsSettings` or from typing. Absent
   * means "not from the annotation": a hand-built draft has no annotation
   * history, and anything the operator types clears the flag.
   */
  teamsAppNameFromAnnotation?: boolean
  teamsAppId: string
  teamsTenantId: string
  /** The stored `teamsSettings.replyOnlyWhenMentioned`, carried raw like the Slack one. */
  teamsReplyOnlyWhenMentioned?: boolean
  telegram: CommunicationChannelGroup[]
  telegramBotHandle: string
  telegramReplyOnlyWhenMentioned: boolean
}

function annotationValue(item: CommunicationChannelItem, keys: readonly string[]): string {
  const annotations = item.metadata?.annotations || {}
  for (const key of keys) {
    const value = annotations[key]?.trim()
    if (value) return value
  }
  return ''
}

export function hasTelegramConfig(
  draft: Pick<
    CommunicationChannelDraftState,
    'telegram' | 'telegramBotHandle' | 'telegramReplyOnlyWhenMentioned'
  >
): boolean {
  return draft.telegram.length > 0 || Boolean(draft.telegramBotHandle.trim())
}

/** A Slack bot user id (the member ID of the bot's profile), as the CRD accepts it. */
const SLACK_BOT_USER_ID_RE = /^[UW][A-Z0-9]{2,31}$/
const SLACK_READABLE_EXTERNAL_BOTS_MAX = 50

/** The ids a save sends: each input line trimmed, blank lines left out. */
export function slackReadableExternalBotIds(lines: string[]): string[] {
  return lines.map(line => line.trim()).filter(Boolean)
}

/**
 * Why the readable bot list cannot be saved, or null. The same rules as the
 * CRD and control-api's validator: at most 50 ids, each a U... or W... bot user
 * id, none listed twice. A legacy B... bot id is refused: Slack posts carry the
 * bot's user id, which is the one the reader compares.
 */
export function slackReadableExternalBotsError(lines: string[]): string | null {
  const ids = slackReadableExternalBotIds(lines)
  if (ids.length > SLACK_READABLE_EXTERNAL_BOTS_MAX) {
    return `List at most ${SLACK_READABLE_EXTERNAL_BOTS_MAX} bots.`
  }
  const invalid = ids.find(id => !SLACK_BOT_USER_ID_RE.test(id))
  if (invalid !== undefined) {
    return invalid.startsWith('B')
      ? `${invalid} is a bot ID. Use the bot's member ID (U... or W...) from its Slack profile.`
      : `${invalid} is not a Slack member ID (U... or W...).`
  }
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
  if (duplicate !== undefined) return `${duplicate} is listed twice.`
  return null
}

/** Slack is on when its settings hold a workspace or a bot handle. The stored list does not count. */
export function hasSlackConfig(
  draft: Pick<
    CommunicationChannelDraftState,
    'slackBotHandle' | 'slackReplyInThreads' | 'slackWorkspaceId'
  >
): boolean {
  return Boolean(draft.slackBotHandle.trim()) || Boolean(draft.slackWorkspaceId.trim())
}

/**
 * Gate for the Slack Request URL and the app manifest, and for nothing else.
 *
 * `hasSlackConfig` counts a `slackBotHandle` seeded from the
 * `clerum.io/slack-bot-label` annotation, which is how a Telegram-only channel
 * carrying a stale label rendered a copyable Request URL and a full manifest for
 * a Slack app that does not exist. An annotation is a leftover label, not a
 * declaration that this channel has a Slack provider, so this gate ignores it
 * even when the spec carries Slack settings: the URL and the manifest wait for
 * a workspace id, or a handle from the spec or typed into the open draft.
 *
 * The Slack settings a save writes read `hasSlackSpecConfig` instead. The
 * annotation still fills the visible App Name field and still decides which tab
 * the edit page opens on.
 */
export function hasSlackProviderConfig(
  draft: Pick<
    CommunicationChannelDraftState,
    'slackBotHandle' | 'slackBotHandleFromAnnotation' | 'slackReplyInThreads' | 'slackWorkspaceId'
  >
): boolean {
  return hasSlackConfig({
    ...draft,
    slackBotHandle: draft.slackBotHandleFromAnnotation ? '' : draft.slackBotHandle,
  })
}

/**
 * Gate for the Slack provider the saved spec carries: the `slackSettings` a
 * save writes. The page's last-provider guard and its valid credential types
 * derive from the spec this gate shapes.
 *
 * It differs from `hasSlackProviderConfig` in one case: a handle seeded from the
 * `clerum.io/slack-bot-label` annotation counts when the loaded spec already
 * carried Slack settings (`slackSettingsPersisted`). control-api counts such a
 * channel as Slack, so dropping its settings on save would silently remove its
 * Slack provider, and a flag toggled on it would never be saved. Without
 * persisted settings the annotation is still a leftover label: a Telegram-only
 * channel carrying it is saved without Slack settings.
 */
export function hasSlackSpecConfig(
  draft: Pick<
    CommunicationChannelDraftState,
    | 'slackBotHandle'
    | 'slackBotHandleFromAnnotation'
    | 'slackSettingsPersisted'
    | 'slackReplyInThreads'
    | 'slackWorkspaceId'
  >
): boolean {
  return hasSlackConfig({
    ...draft,
    slackBotHandle:
      draft.slackBotHandleFromAnnotation && !draft.slackSettingsPersisted
        ? ''
        : draft.slackBotHandle,
  })
}

/** The same test as control-api `hasSlackProviderEnabled` applies to settings. */
function specCarriesSlackSettings(settings: unknown): boolean {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return false
  const record = settings as Record<string, unknown>
  return ['workspaceId', 'botHandle', 'replyOnlyWhenMentioned', 'replyInThreads'].some(
    key => record[key] !== undefined
  )
}

export function hasTeamsConfig(
  draft: Pick<
    CommunicationChannelDraftState,
    'teams' | 'teamsAppName' | 'teamsAppId' | 'teamsTenantId'
  >
): boolean {
  return (
    draft.teams.length > 0 ||
    Boolean(draft.teamsAppName.trim()) ||
    Boolean(draft.teamsAppId.trim()) ||
    Boolean(draft.teamsTenantId.trim())
  )
}

/**
 * Gate for the Teams Request URL, and for nothing else.
 *
 * `hasTeamsConfig` counts a `teamsAppName` seeded from the
 * `clerum.io/teams-app-name` annotation, which is how a Telegram-only channel
 * carrying a stale label rendered a copyable Request URL for a Teams bot that
 * does not exist. An annotation is a leftover label, not a declaration that this
 * channel has a Teams provider.
 *
 * Everything else keeps reading `hasTeamsConfig`: the annotation still fills the
 * visible App Name field, still decides which tab the edit page opens on, and
 * still reaches the saved spec. Only the copyable URL waits for a real Teams
 * provider, whether persisted or typed into the open draft.
 */
export function hasTeamsConfigForRequestUrl(
  draft: Pick<
    CommunicationChannelDraftState,
    'teams' | 'teamsAppName' | 'teamsAppNameFromAnnotation' | 'teamsAppId' | 'teamsTenantId'
  >
): boolean {
  return hasTeamsConfig({
    ...draft,
    teamsAppName: draft.teamsAppNameFromAnnotation ? '' : draft.teamsAppName,
  })
}

export function createCommunicationChannelDraft(
  item: CommunicationChannelItem
): CommunicationChannelDraftState {
  const spec = item.spec || {}
  const slackBotHandleFromSpec = spec.slackSettings?.botHandle || ''
  const slackBotHandleFromLabel = annotationValue(item, ['clerum.io/slack-bot-label'])
  const teamsAppNameFromSpec = spec.teamsSettings?.appName || ''
  const teamsAppNameFromAnnotation = annotationValue(item, ['clerum.io/teams-app-name'])
  return {
    ...(spec.credentialsSecretRef?.name
      ? { credentialsSecretRef: { name: spec.credentialsSecretRef.name } }
      : {}),
    email: spec.email || [],
    slack: spec.slack || [],
    slackBotHandle: slackBotHandleFromSpec || slackBotHandleFromLabel,
    slackBotHandleFromAnnotation: !slackBotHandleFromSpec && Boolean(slackBotHandleFromLabel),
    slackSettingsPersisted: specCarriesSlackSettings(spec.slackSettings),
    slackReplyOnlyWhenMentioned: spec.slackSettings?.replyOnlyWhenMentioned,
    slackReplyInThreads: spec.slackSettings?.replyInThreads === true,
    slackReadableExternalBots: spec.slackSettings?.readableExternalBots || [],
    slackWorkspaceId: spec.slackSettings?.workspaceId || '',
    teams: spec.teams || [],
    teamsAppName: teamsAppNameFromSpec || teamsAppNameFromAnnotation,
    teamsAppNameFromAnnotation: !teamsAppNameFromSpec && Boolean(teamsAppNameFromAnnotation),
    teamsAppId: spec.teamsSettings?.appId || '',
    teamsTenantId: spec.teamsSettings?.tenantId || '',
    teamsReplyOnlyWhenMentioned: spec.teamsSettings?.replyOnlyWhenMentioned,
    telegram: spec.telegram || [],
    telegramBotHandle:
      spec.telegramSettings?.botHandle ||
      annotationValue(item, ['clerum.io/telegram-bot-username', 'clerum.io/bot-username']),
    telegramReplyOnlyWhenMentioned: spec.telegramSettings?.replyOnlyWhenMentioned === true,
  }
}

export function communicationChannelInitialTab(
  item: CommunicationChannelItem
): CommunicationChannelProvider {
  const draft = createCommunicationChannelDraft(item)
  if (hasTelegramConfig(draft)) return 'telegram'
  if (hasSlackConfig(draft)) return 'slack'
  if (hasTeamsConfig(draft)) return 'teams'
  return 'telegram'
}

/**
 * Every top-level `spec` field, and how the edit page treats it.
 *
 * `edited` means the page models it and the operator can change it.
 * `carried` means the page has no controls for it and passes it through
 * untouched.
 *
 * This exists because the save is a full-spec PUT and control-api preserves
 * only `credentialsSecretRef`, so a field missing from BOTH lists is deleted
 * from the CR the next time anyone saves, silently. That is what happened to
 * `email` (#386).
 *
 * `satisfies Record<CommunicationChannelSpecField, ...>` is the point: add a
 * field to the spec type and `tsc --noEmit` fails here until someone decides
 * which list it belongs in. It cannot catch a CRD field that was never added to
 * the TypeScript type, but the UI cannot read such a field either.
 */
type CommunicationChannelSpecField = keyof NonNullable<CommunicationChannelItem['spec']>

export const COMMUNICATION_CHANNEL_SPEC_FIELD_HANDLING = {
  access: 'edited',
  credentialsSecretRef: 'carried',
  email: 'carried',
  hostRef: 'edited',
  slack: 'carried',
  slackSettings: 'edited',
  teams: 'edited',
  teamsSettings: 'edited',
  telegram: 'edited',
  telegramSettings: 'edited',
} satisfies Record<CommunicationChannelSpecField, 'edited' | 'carried'>

/** The part of the spec a save takes from the draft: everything but agent and access. */
export function buildCommunicationChannelSettings(draft: CommunicationChannelDraftState) {
  const telegramEnabled = hasTelegramConfig(draft)
  const slackEnabled = hasSlackSpecConfig(draft)
  const teamsEnabled = hasTeamsConfig(draft)
  const slackReadableBots = slackReadableExternalBotIds(draft.slackReadableExternalBots)
  return {
    // Emitted only when populated. `email: []` is not the same as absent:
    // channel-reader guards on `spec.email?.length`, and writing empty provider
    // arrays onto every channel is the defect that made a Teams channel look
    // like a misconfigured Telegram one.
    ...(draft.email.length ? { email: draft.email } : {}),
    ...(draft.slack.length ? { slack: draft.slack } : {}),
    ...(draft.credentialsSecretRef?.name
      ? { credentialsSecretRef: { name: draft.credentialsSecretRef.name } }
      : {}),
    ...(telegramEnabled
      ? {
          telegram: draft.telegram,
          telegramSettings: {
            ...(draft.telegramBotHandle.trim()
              ? { botHandle: draft.telegramBotHandle.trim() }
              : {}),
            replyOnlyWhenMentioned: draft.telegramReplyOnlyWhenMentioned,
          },
        }
      : {}),
    ...(slackEnabled
      ? {
          slackSettings: {
            ...(draft.slackBotHandle.trim() ? { botHandle: draft.slackBotHandle.trim() } : {}),
            ...(draft.slackReplyOnlyWhenMentioned !== undefined
              ? { replyOnlyWhenMentioned: draft.slackReplyOnlyWhenMentioned }
              : {}),
            replyInThreads: draft.slackReplyInThreads,
            // Emitted only when populated: the save is a full-spec PUT, so an
            // emptied input removes the list from the CR.
            ...(slackReadableBots.length ? { readableExternalBots: slackReadableBots } : {}),
            ...(draft.slackWorkspaceId.trim()
              ? { workspaceId: draft.slackWorkspaceId.trim() }
              : {}),
          },
        }
      : {}),
    ...(teamsEnabled
      ? {
          teams: draft.teams,
          teamsSettings: {
            ...(draft.teamsAppName.trim() ? { appName: draft.teamsAppName.trim() } : {}),
            ...(draft.teamsAppId.trim() ? { appId: draft.teamsAppId.trim() } : {}),
            ...(draft.teamsTenantId.trim() ? { tenantId: draft.teamsTenantId.trim() } : {}),
            ...(draft.teamsReplyOnlyWhenMentioned !== undefined
              ? { replyOnlyWhenMentioned: draft.teamsReplyOnlyWhenMentioned }
              : {}),
          },
        }
      : {}),
  }
}

/**
 * The full spec of a save. The server takes the access from `accessChange` and
 * ignores `spec.access`; it is still sent whole, so that a server without
 * `accessChange` stores `access` instead of an empty list.
 */
export function buildCommunicationChannelSpec(
  draft: CommunicationChannelDraftState,
  access: StoredChannelAccess
) {
  return {
    hostRef: access.hostRef.trim(),
    access: { mode: access.mode, users: access.users, teams: access.teams },
    ...buildCommunicationChannelSettings(draft),
  }
}
