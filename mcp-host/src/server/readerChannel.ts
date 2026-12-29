/**
 * A reader caller is any runtime caller other than rpc-proxy. It acts for the
 * chat on its own channel, so on the routes that decide an approval or read a
 * task it must name that channel: a non-empty channel type other than `rpc`.
 * Channel type `rpc` belongs to the Desktop, whose decisions and task reads
 * come only through rpc-proxy.
 */

/** The 403 body error a reader caller gets when it names no channel or names `rpc`. */
export const READER_CHANNEL_REQUIRED_ERROR = 'Runtime edge channel required'

/**
 * True when a reader caller's channel type is refused: it is not a non-empty
 * string, or it is `rpc`.
 */
export function readerChannelRefused(channelType: unknown): boolean {
  return typeof channelType !== 'string' || channelType.length === 0 || channelType === 'rpc'
}
