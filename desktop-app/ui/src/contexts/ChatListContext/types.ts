import type { ReactNode } from 'react'
import type {
  LatestSidebarChatEntry,
  SessionStateLite,
  SessionsTableFeed,
  SidebarChatEntry,
} from '../../hooks/domain/useAgentChatController'

/**
 * Chat-list / sidebar / session-lifecycle state. Read by AgentWorkspace and
 * SidebarNav. None of these are part of the streaming hot path, so consumers here
 * don't re-render on per-token progress/activity updates.
 */
export interface ChatListContextValue {
  activeChatId: string | null
  chatList: SidebarChatEntry[]
  chatListLoading: boolean
  chatListHasMoreRemoteSessions?: boolean
  latestChatSessions: LatestSidebarChatEntry[]
  latestChatSessionsLoading: boolean
  /**
   * Every session a surface names: the visible rows of the mounted feeds, one
   * per chat, taking the row of `all` when several feeds list it. Labels and
   * titles are read from it, never from one surface's own feed.
   */
  sessionUnion: LatestSidebarChatEntry[]
  /** The All sessions table's feed while the table is open. */
  sessionsTableFeed: SessionsTableFeed | null
  /** Agents whose host access is held: their sessions are hidden everywhere. */
  heldAgentRefs: readonly string[]
  /** Mounts the table's feed for this filter (`null`: every agent); returns the unmount. */
  mountSessionsTableFeed: (agentFilter: string | null) => () => void
  /** Per-chat session lifecycle, keyed by chatId. Drives D.5 badges/banners. */
  sessionStateByChatId: Record<string, SessionStateLite>
  /**
   * Cross-agent per-chat session lifecycle, keyed by `makeTaskKey(agentRef, chatId)`.
   * The sidebar's latest-sessions list spans agents, so it can't use the
   * selected-agent-only `sessionStateByChatId` map.
   */
  sessionStateByChatKey: Record<string, SessionStateLite>
}

export interface ChatListProviderProps {
  value: ChatListContextValue
  children: ReactNode
}
