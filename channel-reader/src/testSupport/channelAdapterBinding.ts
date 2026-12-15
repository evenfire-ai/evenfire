import type { ResolvedCredentials } from '../credentials'
import type { ChannelReader } from '../main'
import type { CommunicationChannelCRD } from '../types'

/**
 * Test support for binding CommunicationChannels to injected adapters the way
 * production does. A channel-scoped lookup returns only the adapter bound to
 * that channel, and only `initializeAdapters` binds one. A test therefore
 * builds the reader with the channel in `channels`, injects its stub adapter
 * under the key `channelAdapterKey` returns, and calls
 * `reader.initializeAdapters(channelCredentials(channels))` once before the
 * step under test. `initializeAdapters` binds the channel and reuses the
 * injected adapter instead of building one.
 */

export type BindableMedium = 'telegram' | 'slack' | 'teams' | 'email'

export type AdapterTestChannelOptions = {
  namespace?: string
  hostRef?: string
  /** Extra spec fields (groups, settings); merged over the medium's minimal spec. */
  spec?: Partial<CommunicationChannelCRD['spec']>
}

/**
 * A CommunicationChannel whose spec makes `initializeAdapters` build (or reuse)
 * an adapter of `medium` for it.
 */
export function adapterTestChannel(
  medium: BindableMedium,
  name: string,
  options: AdapterTestChannelOptions = {}
): CommunicationChannelCRD {
  const hostRef = options.hostRef ?? 'test-host'
  const base: CommunicationChannelCRD['spec'] =
    medium === 'telegram'
      ? { hostRef, telegramSettings: {} }
      : medium === 'slack'
        ? { hostRef, slackSettings: { workspaceId: 'T1' } }
        : medium === 'teams'
          ? { hostRef, teamsSettings: { appId: 'fixture-teams-app', tenantId: 'tenant-1' } }
          : { hostRef, email: [{ channelId: 'INBOX', emails: [`sender-${name}@example.com`] }] }
  return {
    name,
    namespace: options.namespace ?? 'channels',
    spec: { ...base, ...options.spec, hostRef },
  }
}

/**
 * The key `initializeAdapters` stores the adapter of `channel` under, when
 * `channel` is the first (by name) of the channels that share its credentials.
 * Email has one adapter for every email channel, under the key `email`.
 */
export function channelAdapterKey(
  medium: BindableMedium,
  channel: CommunicationChannelCRD
): string {
  return medium === 'email' ? 'email' : `${medium}:${channel.namespace}/${channel.name}`
}

/**
 * Resolved credentials for `channels`, as `prepareCredentials` returns them.
 * Each channel gets its own synthetic token per medium, so each channel gets
 * its own adapter. With `sharedToken` every channel gets the same token per
 * medium, so the channels of one medium share the adapter of the first of
 * them by name.
 */
export function channelCredentials(
  channels: CommunicationChannelCRD[],
  options: { sharedToken?: boolean } = {}
): Map<string, ResolvedCredentials> {
  return new Map(
    channels.map(channel => {
      const suffix = options.sharedToken ? 'shared' : channel.name
      return [
        channel.name,
        {
          telegramBotToken: `fixture-telegram-bot-token-${suffix}`,
          slackBotToken: `fixture-slack-bot-token-${suffix}`,
          teamsAppPassword: `fixture-teams-app-password-${suffix}`,
          emailUsername: 'fixture-email-user',
          emailPassword: 'fixture-email-password',
        },
      ] as const
    })
  )
}

/**
 * Builds the adapters of the channels the reader holds as `start()` does: the
 * reader's own `prepareCredentials` asks its resolver for each channel, then
 * `initializeAdapters` runs on the effective set.
 */
export async function initializeFromResolver(reader: ChannelReader): Promise<void> {
  const internals = reader as unknown as {
    channels: CommunicationChannelCRD[]
    prepareCredentials: (view: CommunicationChannelCRD[]) => Promise<{
      effective: CommunicationChannelCRD[]
      resolved: Map<string, ResolvedCredentials>
    }>
  }
  const prepared = await internals.prepareCredentials(internals.channels)
  internals.channels = prepared.effective
  await reader.initializeAdapters(prepared.resolved)
}
