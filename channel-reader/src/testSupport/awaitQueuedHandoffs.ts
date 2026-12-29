import type { ChannelReader } from '../main'

/**
 * A Slack or Teams hand-off returns once its message is queued on the
 * per-conversation FIFO (`enqueueConversationMessage` in src/main.ts), before
 * the message is processed. Tests that assert the processed outcome of each
 * hand-off wrap their reader with this helper: every hand-off then also waits
 * for the queues to drain, which is what the hand-off awaited before the queue
 * existed.
 */
export function awaitQueuedHandoffs(reader: ChannelReader): ChannelReader {
  const handleSlackHandoff = reader.handleSlackHandoff.bind(reader)
  const handleTeamsHandoff = reader.handleTeamsHandoff.bind(reader)
  reader.handleSlackHandoff = async request => {
    const response = await handleSlackHandoff(request)
    await reader.flushConversationQueues()
    return response
  }
  reader.handleTeamsHandoff = async request => {
    const response = await handleTeamsHandoff(request)
    await reader.flushConversationQueues()
    return response
  }
  return reader
}
