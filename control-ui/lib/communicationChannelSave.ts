import {
  ACCESS_BASE_CHANGED,
  CHANNEL_CHANGED_WHILE_SAVING,
  EVERYONE_CHANGE_NOT_PROCESSED,
  LIST_CHANGE_NOT_PROCESSED,
  PROVIDER_HAS_CONVERSATIONS,
  SETTINGS_BASE_CHANGED,
  accessSubjectsNotFoundText,
} from '@constants/communicationChannelAccess'
import {
  type ChannelAccessChange,
  type ChannelAccessState,
  type ChannelAccessSubject,
  type ChannelSaveAnswer,
  type StoredChannelAccess,
  buildAccessChange,
  opensAgentToEveryone,
} from './communicationChannelAccess'
import {
  type CommunicationChannelDraftState,
  buildCommunicationChannelSpec,
} from './communicationChannelEdit'
import type { CommunicationChannelGroup, CommunicationChannelItem } from './communicationChannels'

type StoredSpec = NonNullable<CommunicationChannelItem['spec']>

/** The settings blocks the server compares with the ones it stores. */
export type ChannelSettingsBase = Pick<
  StoredSpec,
  'telegramSettings' | 'slackSettings' | 'teamsSettings' | 'email'
>

/** A stored conversation. The CRD requires `channelId`, which the group type leaves optional. */
export type ConversationRemoval = {
  provider: 'telegram' | 'teams'
  channelId: CommunicationChannelGroup['channelId']
}

type ChannelSaveInput = {
  /** The channel object the server gave, which the edits of `draft` started from. */
  stored: CommunicationChannelItem
  draft: CommunicationChannelDraftState
  access: StoredChannelAccess
  accessChange: ChannelAccessChange
}

/**
 * The settings blocks of `stored` exactly as the server gave them, never as the
 * form would build them. A missing key says that the channel has no such block.
 */
function channelSettingsBase({ spec = {} }: CommunicationChannelItem): ChannelSettingsBase {
  const { telegramSettings, slackSettings, teamsSettings, email } = spec
  return {
    ...(telegramSettings !== undefined ? { telegramSettings } : {}),
    ...(slackSettings !== undefined ? { slackSettings } : {}),
    ...(teamsSettings !== undefined ? { teamsSettings } : {}),
    ...(email !== undefined ? { email } : {}),
  }
}

/** The body of a channel PUT. */
export function buildChannelSaveBody({ stored, draft, access, accessChange }: ChannelSaveInput) {
  return {
    spec: buildCommunicationChannelSpec(draft, access),
    accessChange,
    settingsBase: channelSettingsBase(stored),
  }
}

/** `draft` without the entries that the server removes for this conversation. */
export function draftWithoutConversation(
  draft: CommunicationChannelDraftState,
  { provider, channelId }: ConversationRemoval
): CommunicationChannelDraftState {
  return { ...draft, [provider]: draft[provider].filter(group => group.channelId !== channelId) }
}

/**
 * The body of the PUT that deletes one conversation. It names the conversation
 * by the exact id the server gave, and changes no access. `draft` no longer has
 * the conversation: a server older than `conversationRemoval` stores its lists.
 */
export function buildConversationDeletionBody({
  conversation: { provider, channelId },
  ...input
}: Omit<ChannelSaveInput, 'accessChange'> & { conversation: ConversationRemoval }) {
  return {
    ...buildChannelSaveBody({ ...input, accessChange: {} }),
    conversationRemoval: { provider, channelId },
  }
}

/** The stored channel in the answer of an accepted PUT, or `null` when the answer has no `spec`. */
export function storedChannelOfAnswer(answer: unknown): CommunicationChannelItem | null {
  if (!answer || typeof answer !== 'object') return null
  const { metadata, spec, status } = answer as CommunicationChannelItem
  return spec && typeof spec === 'object' ? { metadata, spec, status } : null
}

type ApiFailure = { status?: unknown; code?: unknown; body?: unknown }

function apiFailure(error: unknown): ApiFailure {
  return error && typeof error === 'object' ? (error as ApiFailure) : {}
}

/**
 * What a failed channel write says about the channel.
 * - `refused`: an answer the route gives before it writes the channel: any 4xx
 *   other than `communication_channel_crd_outdated`, and the 503s of the two
 *   Slack checks: `slack_app_check_unavailable` and
 *   `slack_email_permission_check_unavailable`.
 * - `unknown`: no answer arrived (a timeout or a network error throws without
 *   a `status`), a 5xx other than those 503s, or the 409
 *   `communication_channel_crd_outdated`, which the route sends after the write.
 */
export function channelWriteFailure(error: unknown): 'refused' | 'unknown' {
  const { status, code } = apiFailure(error)
  if (typeof status !== 'number') return 'unknown'
  if (status >= 400 && status <= 499 && code !== 'communication_channel_crd_outdated') {
    return 'refused'
  }
  if (
    status === 503 &&
    (code === 'slack_app_check_unavailable' || code === 'slack_email_permission_check_unavailable')
  ) {
    return 'refused'
  }
  return 'unknown'
}

function idsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
}

/** An error text as a sentence: one final period, never two. */
export function asSentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`
}

/**
 * The text of a failed channel write that already says what to do next, or
 * `null` when the error's own message is the one to show. `unknownOutcomeText`
 * is the page's next step when nothing says whether the write was stored; the
 * error's own message goes before it.
 */
export function channelWriteErrorText(
  error: unknown,
  nameOf: (subject: ChannelAccessSubject, id: string) => string,
  unknownOutcomeText: string
): string | null {
  const { status, code } = apiFailure(error)
  const body = (apiFailure(error).body ?? {}) as Record<string, unknown>
  if (status === 409 && body.reason === 'access_base_changed') return ACCESS_BASE_CHANGED
  if (status === 409 && body.reason === 'resource_changed') return CHANNEL_CHANGED_WHILE_SAVING
  if (status === 409 && body.reason === 'settings_base_changed') return SETTINGS_BASE_CHANGED
  if (status === 409 && body.reason === 'provider_has_conversations') {
    return PROVIDER_HAS_CONVERSATIONS
  }
  if (status === 422 && code === 'access_subject_not_found') {
    return accessSubjectsNotFoundText([
      ...idsOf(body.userIds).map(id => nameOf('user', id)),
      ...idsOf(body.teamIds).map(id => nameOf('team', id)),
    ])
  }
  if (status === 409 || channelWriteFailure(error) !== 'unknown') return null
  return error instanceof Error && error.message
    ? `${asSentence(error.message)} ${unknownOutcomeText}`
    : unknownOutcomeText
}

/**
 * The warning for an accepted write whose access change the server did not
 * process: a control-api older than `accessChange` stores the spec and grants
 * nobody. `null` when it was processed or there was nothing to process.
 */
export function unprocessedAccessText(
  access: ChannelAccessState,
  answer: ChannelSaveAnswer | undefined
): string | null {
  if (answer?.accessChangeApplied) return null
  if (opensAgentToEveryone(access)) return EVERYONE_CHANGE_NOT_PROCESSED
  const sent = access.loaded ? buildAccessChange(access).access !== undefined : true
  return sent && access.mode === 'members' ? LIST_CHANGE_NOT_PROCESSED : null
}
