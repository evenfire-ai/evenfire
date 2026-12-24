import { latestUserMessage } from '../core/orchestration/toolUseLoopIntentRecovery'
import { isLoopInjectedMessage } from '../core/orchestration/toolUseLoopMessages'
import { isChannelProfileLine } from '../core/orchestration/turnContext'
import type { ChatMessage } from '../core/types'
import type { IncomingMessage } from '../server'

const BLOCK_START = '<turn-context>'
const BLOCK_END = '</turn-context>'

/**
 * The text the loop's workflow intent checks read on a turn whose message shows
 * names: the latest user text with the names replaced by what they stand for.
 * Other people choose their names, so a name such as `run my-workflow recipe`
 * must not read as a request.
 *
 * The channel profile lines are found in the text, because a resumed turn has
 * the block of its snapshot and can have no profile.
 *
 * `undefined` leaves the loop's own reading: the message shows no name, or the
 * latest user message is not the member's (a prompt the loop injected, or the
 * image of a tool result).
 */
export function workflowIntentText(
  messages: ChatMessage[],
  source: Pick<IncomingMessage, 'content' | 'readableContent' | 'sender' | 'senderName'> | undefined
): string | undefined {
  if (source === undefined) return undefined
  const message = latestUserMessage(messages)
  if (!message || isLoopInjectedMessage(message) || message.imageOrigin === 'tool_result') {
    return undefined
  }

  const text = message.content.trim()
  const content = source.content.trim()
  if (source.senderName === undefined && source.readableContent === undefined) {
    return withoutChannelProfile(text, content, source.sender)
  }
  const shown = source.readableContent?.trim() ?? content
  const blockLength = turnContextLength(text, shown)
  const memberText = text.slice(blockLength)
  // A text cut or rewritten on the way here may still hold a name.
  if (!memberText.startsWith(shown)) return content
  const block = withoutNames(text.slice(0, blockLength), source.sender)
  return block + content + memberText.slice(shown.length)
}

/**
 * Length of the turn-context block and the blank space after it, or 0 without
 * one. The member can type the same tags, so the block counts only when the text
 * the member sent follows it.
 */
function turnContextLength(text: string, shown: string): number {
  if (!text.startsWith(BLOCK_START)) return 0
  const end = text.indexOf(BLOCK_END)
  if (end < 0) return 0
  const afterTag = end + BLOCK_END.length
  // The trimmed text of an attachment-only message can end at the tag.
  if (afterTag === text.length) return shown === '' ? afterTag : 0
  if (!text.startsWith('\n\n', afterTag)) return 0
  // The blank line, and the blank space the member's text can start with.
  const afterBlock = text.slice(afterTag).trimStart()
  return afterBlock.startsWith(shown) ? text.length - afterBlock.length : 0
}

/**
 * The text without the channel profile of its block, or `undefined` when no
 * block of this Host with such lines starts it.
 */
function withoutChannelProfile(text: string, content: string, sender: string): string | undefined {
  if (!text.startsWith(BLOCK_START)) return undefined
  const end = text.indexOf(BLOCK_END)
  if (end < 0) return undefined
  // Without a block, the tag at the start is one the member typed. That text can
  // also repeat the start of a real block, and then it follows the block too.
  const typedTag = content.startsWith(BLOCK_START) && text.startsWith(content)
  if (typedTag && turnContextLength(text, content) === 0) return undefined
  const block = text.slice(0, end)
  if (!block.split('\n').some(isChannelProfileLine)) return undefined
  return withoutNames(block, sender) + text.slice(end)
}

/**
 * A turn-context block without the channel profile lines and with the sender id
 * in its sender line. A quoted value holds no line break, so each line starts
 * with a key the Host wrote.
 */
function withoutNames(block: string, sender: string): string {
  return block
    .split('\n')
    .filter(line => !isChannelProfileLine(line))
    .map(line => (line.startsWith('sender: ') ? `sender: ${sender}` : line))
    .join('\n')
}
