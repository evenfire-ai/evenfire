import type { LatestSidebarChatEntry } from '@hooks/domain/useAgentChatController'

/** Title shown for an open conversation that no chat list has described yet. */
export const UNKNOWN_CONVERSATION_TITLE = 'Conversation'

/**
 * The entry of the conversation that is currently open, read from the session
 * union every surface names (`sessionUnion`): the sidebar, the session lists,
 * the header and the tab then show one title per chat, also when two feeds
 * loaded it with different titles.
 *
 * Returns `undefined` when no mounted feed describes the chat. Callers that
 * render a name use `openConversationTitle`; callers that persist one keep
 * `undefined`.
 */
export function findConversationEntry(
  sessionUnion: readonly LatestSidebarChatEntry[],
  agentRef: string | null,
  chatId: string | null
): LatestSidebarChatEntry | undefined {
  if (!chatId || !agentRef) return undefined
  return sessionUnion.find(chat => chat.agentRef === agentRef && chat.id === chatId)
}

/** Title to display for the open conversation. */
export function openConversationTitle(
  sessionUnion: readonly LatestSidebarChatEntry[],
  agentRef: string | null,
  chatId: string | null
): string {
  const title = findConversationEntry(sessionUnion, agentRef, chatId)?.title.trim()
  return title || UNKNOWN_CONVERSATION_TITLE
}
