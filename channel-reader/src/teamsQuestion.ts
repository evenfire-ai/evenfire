/** What a Teams hand-off says about the conversation its question belongs to, and about its quotes. */
import { rootTeamsConversationId } from './channels/teams'
import type { TeamsQuestionQuote, TeamsReadTarget } from './teamsContextTypes'
import type { Message } from './types'

const QUOTE_AUTHORS: ReadonlySet<unknown> = new Set<TeamsQuestionQuote['author']>([
  'this_bot',
  'sender',
  'other',
])

/**
 * The quotes of a hand-off body, which is parsed JSON of no checked type. An
 * entry with a wrong shape stays as a quote without a message id, so it is
 * counted for the model instead of disappearing.
 */
export function teamsQuotesFromHandoff(value: unknown): TeamsQuestionQuote[] {
  if (!Array.isArray(value)) return []
  return value.map((entry: unknown): TeamsQuestionQuote => {
    const quote = (entry ?? {}) as Partial<Record<keyof TeamsQuestionQuote, unknown>>
    if (typeof quote.messageId !== 'string' || !QUOTE_AUTHORS.has(quote.author)) {
      return { messageId: '', author: 'other' }
    }
    return {
      messageId: quote.messageId,
      author: quote.author as TeamsQuestionQuote['author'],
      ...(typeof quote.name === 'string' ? { name: quote.name } : {}),
      ...(typeof quote.text === 'string' ? { text: quote.text } : {}),
    }
  })
}

/**
 * Where a question outside a 1:1 chat was written: a channel thread when it has
 * a thread root that is not the question itself, a channel, or a chat. A
 * conversation of unknown type is read as a chat.
 */
export function teamsQuestionScope(msg: Message): TeamsReadTarget['scope'] {
  if (msg.providerIdentity?.providerChannelType !== 'channel') return 'chat'
  return msg.threadId && msg.threadId !== msg.messageId ? 'thread' : 'channel'
}

/** The conversation to read; null for a channel message whose team the hand-off does not say. */
export function teamsReadTarget(msg: Message): TeamsReadTarget | null {
  const scope = teamsQuestionScope(msg)
  if (scope === 'chat') return { scope, chatId: msg.channelId }
  const teamGroupId = msg.teamsTeamGroupId
  if (!teamGroupId) return null
  const channelId = rootTeamsConversationId(
    msg.providerIdentity?.providerChannelId ?? msg.channelId
  )
  return scope === 'thread'
    ? { scope, teamGroupId, channelId, rootId: msg.threadId! }
    : { scope, teamGroupId, channelId }
}
