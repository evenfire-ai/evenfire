import { CHANNEL_CREDENTIAL_FIELDS } from '@components/ChannelCredentialsPanel/constants'
import {
  ACCESS_BASE_CHANGED,
  CHANNEL_CHANGED_WHILE_SAVING,
  CHANNEL_GONE,
  type CHANNEL_SAVE_TITLES,
  EVERYONE_CHANGE_NOT_PROCESSED,
  LIST_CHANGE_NOT_PROCESSED,
  PROVIDER_HAS_CONVERSATIONS,
  SETTINGS_BASE_CHANGED,
  accessSubjectsNotFoundText,
  channelNameTakenText,
} from '@constants/communicationChannelAccess'
import { SLACK_EMAIL_SCOPE } from '@constants/slackEmailPermission'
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
export type ConversationRemoval = Pick<CommunicationChannelGroup, 'channelId'> & {
  provider: 'telegram' | 'teams'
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

/** The message of a save that did not end well: what it left, and what to do. */
export type ChannelSaveError = { outcome: keyof typeof CHANNEL_SAVE_TITLES; text: string }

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

/**
 * What a save left when a write of it failed. `saved`: another write of the same
 * save was stored. `unknown`: nothing says whether the failed one was stored.
 */
export function failedSaveOutcome(saved: boolean, unknown: boolean): ChannelSaveError['outcome'] {
  if (saved) return unknown ? 'someMaybeNotSaved' : 'someNotSaved'
  return unknown ? 'maybeNotSaved' : 'notSaved'
}

function idsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
}

/** The names in a list of channels that control-api sends as `namespace/name`. */
function quotedChannels(value: unknown): string {
  return idsOf(value)
    .map(ref => `"${ref.slice(ref.indexOf('/') + 1)}"`)
    .join(', ')
}

/** An error text as a sentence: one final period, never two. */
export function asSentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`
}

/**
 * The 400 of a channel write that needs a credential the channel does not have.
 * control-api sends no `code` with it, only one of these two sentences
 * (`resources.ts`: a create or an email permission check, and an edit that
 * enables a provider).
 */
const MISSING_CREDENTIAL =
  /^credentials\["([a-z-]+)"\] is required (?:for this CommunicationChannel provider|to enable the [a-z]+ provider on this CommunicationChannel)$/

/**
 * The 404 of a channel that was deleted: the sentence of `K8sNotFoundError`, or
 * the one of the Kubernetes API when it was deleted during the write. Any other
 * 404, such as a Secret, is not about the channel.
 */
const CHANNEL_NOT_FOUND = /^communicationchannels[./].* not found\b/

/** The message for each field of a 422 `{ errors }`, or `null` for another body. */
function fieldErrorsText(errors: unknown): string | null {
  if (!Array.isArray(errors)) return null
  const messages = errors.flatMap((entry: unknown) => {
    const { field, message } = (entry ?? {}) as { field?: unknown; message?: unknown }
    if (typeof message !== 'string' || !message) return []
    const sentence = asSentence(message[0]!.toUpperCase() + message.slice(1))
    return field === 'spec.hostRef' && message.endsWith(' does not exist')
      ? [`${sentence} Choose another agent and save again.`]
      : [sentence]
  })
  return messages.length ? messages.join(' ') : null
}

/**
 * The text of a create refused because the name is in use, or `null` for any
 * other error. The Kubernetes API sends this 409, without a code, for the
 * channel or for its credentials Secret, whose name comes from the channel's.
 */
export function channelNameRefusalText(error: unknown, name: string): string | null {
  const { status, body } = apiFailure(error)
  const sentence = (body as { error?: unknown } | undefined)?.error
  return status === 409 && typeof sentence === 'string' && sentence.endsWith(' already exists')
    ? channelNameTakenText(name)
    : null
}

/**
 * Why a write of a channel or of its credentials was refused and what to do,
 * for a missing credential, a deleted channel and the refusals of the Slack
 * checks; `null` for any other error. `emailLinkingNoticeShown`: the page shows
 * "Email linking is off", which already names the permission and the steps.
 */
export function channelRefusalText(
  error: unknown,
  emailLinkingNoticeShown: boolean
): string | null {
  const { status, code } = apiFailure(error)
  const body = (apiFailure(error).body ?? {}) as Record<string, unknown>
  if (status === 409 && code === 'slack_email_permission_required') {
    return emailLinkingNoticeShown
      ? 'The channel cannot be set to "Everyone in Evenfire" until email linking is on. See the notice above.'
      : `"Everyone in Evenfire" needs a Slack app with the ${SLACK_EMAIL_SCOPE} permission. Add the permission, reinstall the app and save its bot token again. In a workspace your company does not administer, choose "Only selected members and teams".`
  }
  if (status === 409 && code === 'slack_app_shared') {
    const channels = quotedChannels(body.conflictingChannels)
    return `This channel's bot token belongs to the same Slack app as ${idsOf(body.conflictingChannels).length > 1 ? 'the External Channels' : 'the External Channel'} ${channels}. Each External Channel needs its own Slack app. Enter the bot token of another Slack app in the Provider step and save again, or replace the bot token of ${channels}.`
  }
  if (status === 503 && code === 'slack_app_check_unavailable') {
    const channels = quotedChannels(body.unansweredChannels)
    const unanswered = channels
      ? ` The check got no result for ${channels}. If this continues, replace the Slack bot token of each one or remove Slack from it.`
      : ''
    return `Evenfire could not check whether another External Channel uses the same Slack app. Try again in a moment.${unanswered}`
  }
  if (status === 503 && code === 'slack_email_permission_check_unavailable') {
    return `Evenfire could not check whether this channel's Slack app has the ${SLACK_EMAIL_SCOPE} permission. Try again in a moment.`
  }
  if (typeof body.error !== 'string') return null
  if (status === 404 && CHANNEL_NOT_FOUND.test(body.error)) return CHANNEL_GONE
  if (status !== 400) return null
  if (code === 'slack_bot_token_rejected') {
    return `${asSentence(body.error)} Enter a valid bot token in the Provider step and save again.`
  }
  const key = MISSING_CREDENTIAL.exec(body.error)?.[1]
  const field = CHANNEL_CREDENTIAL_FIELDS.find(entry => entry.key === key)
  return field ? `Enter the ${field.label} in the Provider step and save again.` : null
}

/**
 * The text of a failed channel write that already says what to do next, or
 * `null` when the error's own message is the one to show. `unknownOutcomeText`
 * is the page's next step when nothing says whether the write was stored; the
 * error's own message goes before it. `emailLinkingNoticeShown` is the one of
 * `channelRefusalText`. The text does not say whether the channel was saved: the
 * title does (`ChannelSaveError`).
 */
export function channelWriteErrorText(
  error: unknown,
  nameOf: (subject: ChannelAccessSubject, id: string) => string,
  unknownOutcomeText: string,
  emailLinkingNoticeShown: boolean
): string | null {
  const refusal = channelRefusalText(error, emailLinkingNoticeShown)
  if (refusal) return refusal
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
  if (status === 422) {
    const fields = fieldErrorsText(body.errors)
    if (fields) return fields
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
