import { isDeepStrictEqual } from 'node:util'
import { isPlainObject } from '../utils/isPlainObject.js'

type ChannelSpec = Record<string, unknown>
type Issue = { field: string; message: string }

const SETTINGS_BLOCKS = ['telegramSettings', 'slackSettings', 'teamsSettings', 'email'] as const
const CONVERSATION_LISTS = ['telegram', 'teams', 'slack'] as const
/** The settings block of each provider whose conversations a save can remove. */
const SETTINGS_OF = { telegram: 'telegramSettings', teams: 'teamsSettings' } as const

type ConversationProvider = keyof typeof SETTINGS_OF
const CONVERSATION_PROVIDERS = Object.keys(SETTINGS_OF) as ConversationProvider[]

/**
 * The part of a channel PUT that says which settings the page loaded. `base`
 * holds the settings blocks of that channel; a block it does not hold was not
 * stored then. `removal` names the conversation the operator deleted.
 */
type SettingsSave = {
  kind: 'with_base'
  base: Record<string, unknown>
  removal: { provider: ConversationProvider; channelId: string } | null
}

export type CommunicationChannelSettingsSaveRequest =
  | SettingsSave
  /** A client that sends the whole spec, its conversation lists included. */
  | { kind: 'without_base' }
  | { kind: 'invalid'; errors: Issue[] }

export type CommunicationChannelSettingsSaveResolution =
  | { kind: 'resolved'; spec: ChannelSpec }
  /**
   * `settings_base_changed`: the stored settings are not the ones the page
   * loaded. `provider_has_conversations`: the save turns off a provider that
   * still has a conversation.
   */
  | { kind: 'refused'; reason: 'settings_base_changed' | 'provider_has_conversations' }

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return (values as readonly unknown[]).includes(value)
}

function readBase(value: unknown, errors: Issue[]): Record<string, unknown> {
  if (!isPlainObject(value)) {
    errors.push({ field: 'settingsBase', message: 'must be an object' })
    return {}
  }
  for (const [key, block] of Object.entries(value)) {
    const field = `settingsBase.${key}`
    if (!isOneOf(SETTINGS_BLOCKS, key)) {
      errors.push({ field, message: 'is not accepted here' })
    } else if (key === 'email') {
      if (!Array.isArray(block)) errors.push({ field, message: 'must be an array' })
    } else if (!isPlainObject(block)) {
      errors.push({ field, message: 'must be an object' })
    }
  }
  return value
}

function readRemoval(value: unknown, errors: Issue[]): SettingsSave['removal'] {
  if (!isPlainObject(value)) {
    errors.push({ field: 'conversationRemoval', message: 'must be an object' })
    return null
  }
  const { provider, channelId, ...unknown } = value
  for (const key of Object.keys(unknown)) {
    errors.push({ field: `conversationRemoval.${key}`, message: 'is not accepted here' })
  }
  const knownProvider = isOneOf(CONVERSATION_PROVIDERS, provider)
  if (!knownProvider) {
    errors.push({
      field: 'conversationRemoval.provider',
      message: `must be one of ${CONVERSATION_PROVIDERS.join(', ')}`,
    })
  }
  // The empty string is accepted: a stored conversation can hold it.
  if (typeof channelId !== 'string') {
    errors.push({ field: 'conversationRemoval.channelId', message: 'must be a string' })
    return null
  }
  return knownProvider ? { provider, channelId } : null
}

/** Reads `settingsBase` and `conversationRemoval` and collects every rule they break. */
export function readCommunicationChannelSettingsSave(body: {
  settingsBase: unknown
  conversationRemoval: unknown
}): CommunicationChannelSettingsSaveRequest {
  const { settingsBase, conversationRemoval } = body
  if (settingsBase === undefined) {
    if (conversationRemoval === undefined) return { kind: 'without_base' }
    const errors = [{ field: 'conversationRemoval', message: 'needs a settingsBase' }]
    return { kind: 'invalid', errors }
  }
  const errors: Issue[] = []
  const base = readBase(settingsBase, errors)
  const removal =
    conversationRemoval === undefined ? null : readRemoval(conversationRemoval, errors)
  return errors.length > 0 ? { kind: 'invalid', errors } : { kind: 'with_base', base, removal }
}

/**
 * The spec that a save with a base writes. The settings are the requested ones,
 * when the stored ones are still those the page loaded. The conversation lists
 * are the stored ones, because confirmations and unlinks write them while a page
 * is open: the requested lists are not read, and only the conversation that the
 * operator deleted goes.
 */
export function resolveCommunicationChannelSettingsSave(params: {
  stored: ChannelSpec
  requested: ChannelSpec
  save: SettingsSave
}): CommunicationChannelSettingsSaveResolution {
  const { stored, requested, save } = params
  if (SETTINGS_BLOCKS.some(block => !isDeepStrictEqual(save.base[block], stored[block]))) {
    return { kind: 'refused', reason: 'settings_base_changed' }
  }

  const spec = { ...requested }
  for (const list of CONVERSATION_LISTS) {
    delete spec[list]
    if (stored[list] !== undefined) spec[list] = stored[list]
  }
  if (save.removal) {
    const { provider, channelId } = save.removal
    const kept = conversationsOf(spec, provider).filter(
      entry => !isPlainObject(entry) || entry.channelId !== channelId
    )
    if (kept.length > 0) spec[provider] = kept
    else delete spec[provider]
  }

  const turnsOffWithConversations = CONVERSATION_PROVIDERS.some(
    provider =>
      !isPlainObject(spec[SETTINGS_OF[provider]]) && conversationsOf(spec, provider).length > 0
  )
  return turnsOffWithConversations
    ? { kind: 'refused', reason: 'provider_has_conversations' }
    : { kind: 'resolved', spec }
}

function conversationsOf(spec: ChannelSpec, provider: ConversationProvider): unknown[] {
  const list = spec[provider]
  return Array.isArray(list) ? list : []
}
