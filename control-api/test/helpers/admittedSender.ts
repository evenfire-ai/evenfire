import { expect } from 'vitest'

/**
 * The whole answer of `resolveExternalChannelSender` for an admitted sender, for
 * `toEqual`: a field it does not name fails. The channel is matched by the name
 * and the namespace of the receiving channel, `channels` in every fixture.
 */
export function admittedSender(userId: string, channelName: string) {
  return {
    ok: true,
    userId,
    channel: expect.objectContaining({
      metadata: expect.objectContaining({ name: channelName, namespace: 'channels' }),
    }),
  }
}
