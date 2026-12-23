import { quotePromptValue } from '@clerum/gfs-interaction-policy'
import { latestUserMessage } from '../core/orchestration/toolUseLoopIntentRecovery'
import { isLoopInjectedMessage } from '../core/orchestration/toolUseLoopMessages'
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
 * `undefined` leaves the loop's own reading: the message shows no name, or the
 * latest user message is not the member's (a prompt the loop injected, or the
 * image of a tool result).
 */
export function workflowIntentText(
  messages: ChatMessage[],
  source: Pick<IncomingMessage, 'content' | 'readableContent' | 'sender' | 'senderName'> | undefined
): string | undefined {
  if (source?.senderName === undefined && source?.readableContent === undefined) return undefined
  const message = latestUserMessage(messages)
  if (!message || isLoopInjectedMessage(message) || message.imageOrigin === 'tool_result') {
    return undefined
  }

  const text = message.content.trim()
  const content = source.content.trim()
  const shown = source.readableContent?.trim() ?? content
  const blockLength = turnContextLength(text, shown)
  const memberText = text.slice(blockLength)
  // A text cut or rewritten on the way here may still hold a name.
  if (!memberText.startsWith(shown)) return content
  const block = withSenderId(text.slice(0, blockLength), source)
  return block + content + memberText.slice(shown.length)
}

/**
 * Length of the turn-context block and its blank line, or 0 without one. The
 * member can type the same tags, so the block counts only when the text the
 * member sent follows it.
 */
function turnContextLength(text: string, shown: string): number {
  if (!text.startsWith(BLOCK_START)) return 0
  const end = text.indexOf(BLOCK_END)
  if (end < 0) return 0
  const afterTag = end + BLOCK_END.length
  // The trimmed text of an attachment-only message can end at the tag.
  if (afterTag === text.length) return shown === '' ? afterTag : 0
  const length = afterTag + 2
  return text.startsWith(`\n\n${shown}`, afterTag) ? length : 0
}

function withSenderId(
  block: string,
  source: Pick<IncomingMessage, 'sender' | 'senderName'>
): string {
  if (source.senderName === undefined) return block
  const line = `\nsender: ${quotePromptValue(source.senderName)}\n`
  const at = block.indexOf(line)
  if (at < 0) return block
  return `${block.slice(0, at)}\nsender: ${source.sender}\n${block.slice(at + line.length)}`
}
