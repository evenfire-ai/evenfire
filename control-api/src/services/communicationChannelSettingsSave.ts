import { isDeepStrictEqual } from 'node:util'
import { isPlainObject } from '../utils/isPlainObject.js'

type ChannelSpec = Record<string, unknown>
type Issue = { field: string; message: string }

const SETTINGS_BLOCKS = ['telegramSettings', 'slackSettings', 'teamsSettings', 'email'] as const

/**
 * The part of a channel PUT that says which settings the page loaded. `base`
 * holds the settings blocks of that channel; a block it does not hold was not
 * stored then.
 */
type SettingsSave = {
  kind: 'with_base'
  base: Record<string, unknown>
}

export type CommunicationChannelSettingsSaveRequest =
  | SettingsSave
  | { kind: 'without_base' }
  | { kind: 'invalid'; errors: Issue[] }

export type CommunicationChannelSettingsSaveResolution =
  | { kind: 'resolved'; spec: ChannelSpec }
  /** The stored settings are not the ones the page loaded. */
  | { kind: 'refused'; reason: 'settings_base_changed' }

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

/** Reads `settingsBase` and collects every rule it breaks. */
export function readCommunicationChannelSettingsSave(body: {
  settingsBase: unknown
}): CommunicationChannelSettingsSaveRequest {
  if (body.settingsBase === undefined) return { kind: 'without_base' }
  const errors: Issue[] = []
  const base = readBase(body.settingsBase, errors)
  return errors.length > 0 ? { kind: 'invalid', errors } : { kind: 'with_base', base }
}

/** The requested spec, when the stored settings are still those the page loaded. */
export function resolveCommunicationChannelSettingsSave(params: {
  stored: ChannelSpec
  requested: ChannelSpec
  save: SettingsSave
}): CommunicationChannelSettingsSaveResolution {
  const { stored, requested, save } = params
  return SETTINGS_BLOCKS.every(block => isDeepStrictEqual(save.base[block], stored[block]))
    ? { kind: 'resolved', spec: requested }
    : { kind: 'refused', reason: 'settings_base_changed' }
}
