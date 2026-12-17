import type { SecretEditState } from '@clerum/frontend-components'
import { CHANNEL_CREDENTIAL_FIELDS } from '@components/ChannelCredentialsPanel/constants'
import type { CredentialEditStates, CredentialKey } from '@components/ChannelCredentialsPanel/types'
import type { ChannelType } from './channelTypes'

export type CredentialOperation =
  | { kind: 'replace'; key: CredentialKey; label: string; value: string }
  | { kind: 'clear'; key: CredentialKey; label: string }

export function credentialStateIsDirty(state: SecretEditState | undefined): boolean {
  return state?.status === 'replaced' || state?.status === 'cleared'
}

/**
 * Turns the panel's dirty fields into credential writes.
 *
 * A field is writable when the proposed channel configures its provider, or
 * when the channel's Secret already holds that key. The second case is a
 * channel whose provider the edit page does not count (a stale Slack label with
 * stored Slack keys and no Slack settings): the credentials API checks the key
 * allowlist, the characters of a Slack bot token and, for a channel that is a
 * Slack channel, the one-app rule; a channel with no Slack settings is not a
 * Slack channel, so replacing or clearing a key it already holds is valid, and
 * refusing it left the operator no way to change a stored token from the page.
 * A key that is not stored, for a provider the channel does not configure,
 * stays refused, and so does a blank replacement.
 *
 * `storedKeys` is the key list from `GET .../credentials`, or null when that
 * read failed or has not landed; null adds no writable key beyond those of the
 * configured providers.
 */
export function buildCredentialOperationPlan(
  states: CredentialEditStates,
  validChannelTypes: readonly ChannelType[],
  storedKeys: readonly string[] | null
): { operations: CredentialOperation[]; invalidLabels: string[] } {
  const valid = new Set(validChannelTypes)
  const operations: CredentialOperation[] = []
  const invalidLabels: string[] = []

  for (const field of CHANNEL_CREDENTIAL_FIELDS) {
    const state = states[field.key]
    if (!credentialStateIsDirty(state)) continue
    if (!valid.has(field.channelType) && !storedKeys?.includes(field.key)) {
      invalidLabels.push(field.label)
      continue
    }
    if (state?.status === 'replaced') {
      const value = state.value.trim()
      if (value) operations.push({ kind: 'replace', key: field.key, label: field.label, value })
      else invalidLabels.push(field.label)
    } else if (state?.status === 'cleared') {
      operations.push({ kind: 'clear', key: field.key, label: field.label })
    }
  }
  return { operations, invalidLabels }
}

export function cleanCredentialStates(
  states: CredentialEditStates,
  successfulKeys: readonly CredentialKey[]
): CredentialEditStates {
  const successful = new Set(successfulKeys)
  return Object.fromEntries(
    Object.entries(states).map(([key, state]) => [
      key,
      successful.has(key as CredentialKey) ? { status: 'untouched' } : state,
    ])
  ) as CredentialEditStates
}
