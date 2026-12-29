import type { ReactNode } from 'react'
import type { ChatLocalMatch } from '../../lib/chatLocalSearch'
import type { ChatMessageSemanticModel } from '../../lib/chatMessageSemantics'
import type { AgentChatMessage, AgentMessageActivity, TaskProgress } from '../../uiTypes'

/**
 * The conversation transcript plus the per-message streaming maps (the hot path:
 * activity/progress fire on every SSE event). ChatThread is the sole consumer, so
 * isolating this here keeps the streaming storm from re-rendering the composer,
 * sidebar, workspace and fleet board.
 */
export interface ChatThreadStateContextValue {
  activeChatId: string | null
  activeMessages: AgentChatMessage[]
  groupedMessages: Array<{ role: 'user' | 'assistant' | 'system'; items: AgentChatMessage[] }>
  chatMessagesLoading: boolean
  hasOlderMessages: boolean
  olderMessagesLoading: boolean
  handleLoadOlderMessages: () => Promise<void>
  activityByMessageId: Record<string, AgentMessageActivity>
  progressByMessageId: Record<string, TaskProgress>
  localSearchQuery: string
  localSearchCurrentMatch: ChatLocalMatch | null
  semanticModelsByMessageId: ReadonlyMap<string, ChatMessageSemanticModel>
  artifactPresentationScope?: string
  artifactPresentationRevision?: number
  hostAuthorityRevision?: number
  getHostAuthorityEpoch?: (agentRef: string) => number
  isArtifactPresentationScopeCurrent?: (
    scope: string,
    revision: number,
    agentRef: string,
    epoch: number
  ) => boolean
  chatPresentationRevision?: number
  isChatPresentationCurrent?: (
    chatId: string | null,
    agentRef: string | null,
    revision: number
  ) => boolean
  semanticFailuresByMessageId?: ReadonlyMap<string, Readonly<{ messageId: string; source: string }>>
  canShowSemanticFailure?: (messageId: string, source: string) => boolean
}

export interface ChatThreadStateProviderProps {
  value: ChatThreadStateContextValue
  children: ReactNode
}
