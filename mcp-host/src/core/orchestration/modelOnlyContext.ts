import { type ChatMessage, textContentFromParts } from '../types'
import { isLoopInjectedMessage } from './toolUseLoopMessages'

export const MODEL_ONLY_CONTEXT_TARGET_MISSING = 'MODEL_ONLY_CONTEXT_TARGET_MISSING'

/** The member's message of the turn: the predicate of prePrune's `findLastUserIndex`. */
function isMemberUserMessage(message: ChatMessage): boolean {
  return (
    message.role === 'user' &&
    message.imageOrigin !== 'tool_result' &&
    !isLoopInjectedMessage(message)
  )
}

function lastIndexWhere(messages: ChatMessage[], predicate: (m: ChatMessage) => boolean): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (predicate(messages[index])) return index
  }
  return -1
}

/**
 * Returns a copy of `messages` in which one target message is replaced by a
 * copy that carries `block`; `messages` and its elements are never changed.
 *
 * The target is the newest member message (role `user`, not a tool-result
 * image carrier, not loop-injected). When compaction archived it, the
 * fallback target is the newest `user` message of any kind. With
 * `contentParts` the block is its own text part (first on the member's
 * message, last on the fallback, so a carrier's banner stays `parts[0]`) and
 * `content` is recomputed from the text parts. Without parts the block is
 * joined before (member) or after (fallback) `content`.
 *
 * Throws `MODEL_ONLY_CONTEXT_TARGET_MISSING` when no `user` message exists.
 */
export function projectModelOnlyContext(messages: ChatMessage[], block: string): ChatMessage[] {
  let index = lastIndexWhere(messages, isMemberUserMessage)
  const onMember = index >= 0
  if (!onMember) index = lastIndexWhere(messages, message => message.role === 'user')
  if (index < 0) throw new Error(MODEL_ONLY_CONTEXT_TARGET_MISSING)

  const target = messages[index]
  let projected: ChatMessage
  if (target.contentParts) {
    const blockPart = { type: 'text' as const, text: block }
    const contentParts = onMember
      ? [blockPart, ...target.contentParts]
      : [...target.contentParts, blockPart]
    projected = { ...target, contentParts, content: textContentFromParts(contentParts) }
  } else {
    projected = {
      ...target,
      content: onMember ? `${block}\n\n${target.content}` : `${target.content}\n\n${block}`,
    }
  }
  const copy = messages.slice()
  copy[index] = projected
  return copy
}
