import { useCallback, useContext, useEffect, useSyncExternalStore } from 'react'
import { ChatComposerStateContext } from '../contexts/ChatComposerStateContext/context'
import {
  cancelPendingResourceComposerPrefill,
  claimPendingResourceComposerPrefill,
  completeComposerDraftHandoff,
  getComposerDraft,
  getComposerDraftOwnerConflict,
  getComposerDraftScopeGeneration,
  setComposerDraft,
  subscribeComposerDraft,
  subscribeComposerDraftScope,
} from '../lib/composerDraftStore'

export type ComposerDraftWriteResult =
  | { accepted: true }
  | { accepted: false; reason: 'stale-owner'; ownerTabId: string | null }

/**
 * Subscribes to the exact composer draft cell. Rejected writes never create a
 * hook-local fallback, so the store remains the sole source of displayed text.
 */
export function useComposerDraft(
  chatId: string | null,
  agentRef?: string,
  workspaceTabId?: string | null,
  requiresWorkspaceOwner = false
): readonly [string, (value: string) => ComposerDraftWriteResult, string | null] {
  const composerState = useContext(ChatComposerStateContext)
  const draftScope = useSyncExternalStore(
    subscribeComposerDraftScope,
    getComposerDraftScopeGeneration
  )
  const destinationTabId =
    workspaceTabId === undefined
      ? (composerState?.composerDraftOwnerId ?? composerState?.workspaceChatTabId ?? null)
      : workspaceTabId
  useEffect(() => {
    if (!destinationTabId) return
    if (chatId) {
      completeComposerDraftHandoff(destinationTabId, chatId, agentRef ?? '')
      cancelPendingResourceComposerPrefill(destinationTabId)
      return
    }
    if (!agentRef) return
    claimPendingResourceComposerPrefill(destinationTabId, agentRef)
  }, [agentRef, chatId, destinationTabId])
  const subscribe = useCallback(
    (listener: () => void) => subscribeComposerDraft(chatId, listener, agentRef, destinationTabId),
    [agentRef, chatId, destinationTabId]
  )
  const getOwnerConflict = useCallback(
    () => getComposerDraftOwnerConflict(chatId, agentRef, destinationTabId),
    [agentRef, chatId, destinationTabId]
  )
  const draft = useSyncExternalStore(subscribe, () =>
    requiresWorkspaceOwner && !chatId && !destinationTabId
      ? ''
      : getComposerDraft(chatId, agentRef, destinationTabId)
  )
  const ownerConflictTabId = useSyncExternalStore(subscribe, getOwnerConflict, getOwnerConflict)
  const setDraft = useCallback(
    (value: string): ComposerDraftWriteResult => {
      if (draftScope !== getComposerDraftScopeGeneration()) {
        return { accepted: false, reason: 'stale-owner', ownerTabId: null }
      }
      if (requiresWorkspaceOwner && !chatId && !destinationTabId) {
        return { accepted: false, reason: 'stale-owner', ownerTabId: null }
      }
      if (setComposerDraft(chatId, value, agentRef, destinationTabId)) {
        return { accepted: true }
      }

      const ownerTabId = getComposerDraftOwnerConflict(chatId, agentRef, destinationTabId)
      return { accepted: false, reason: 'stale-owner', ownerTabId }
    },
    [agentRef, chatId, destinationTabId, draftScope, requiresWorkspaceOwner]
  )
  return [draft, setDraft, ownerConflictTabId] as const
}
