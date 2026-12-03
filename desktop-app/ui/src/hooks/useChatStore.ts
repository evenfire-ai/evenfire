import { useCallback } from 'react'
import type {
  CatalogHideItem,
  CatalogSessionsPage,
  CatalogSessionsQuery,
  ChatAuthorityScope,
  ChatCreateOptions,
  ChatDeleteFence,
  ChatMessage,
  ReplaceChatMessagesOptions,
  SessionMessagesQuery,
  SessionsListQuery,
  SessionsListResult,
} from '../../../src/types'
import { hostApprovalModeEpoch, resetHostApprovalModeStore } from '../lib/hostApprovalModeStore'
import {
  clearPendingModelIntent,
  clearPreChatModelIntent,
  getPendingModelIntent,
  getPreChatModelIntent,
  setPendingModelIntent,
  setPreChatModelIntent,
} from '../lib/hostModelIntentStore'
import {
  markHostModelSelectionChanged,
  resetHostModelSelectionStore,
} from '../lib/hostModelSelectionStore'

// The session lifecycle types live in the shared `src/types` (they cross the
// IPC bridge from the server). Re-exported here so existing UI imports from
// `useChatStore` keep working. The `window.clerum` shape is declared canonically
// in `desktop-app/src/renderer.d.ts` (chat + rpc session methods included).
export type {
  ContextBreakdownLite,
  ContextBreakdownResult,
  HostModelOption,
  HostModelsResult,
  PendingApprovalLite,
  SessionLifecycleState,
  SessionTokensLite,
  SetHostModelResult,
} from '../../../src/types'

const SESSION_CATALOG_TTL_MS = 5_000

type CachedRequest<T> = {
  expiresAt: number
  /** Host the request was issued against; the key's scope segment may contain ':'. */
  hostRef: string
  promise: Promise<T>
}

/**
 * A catalog page with the sequence number and the approval-mode write epoch
 * taken when its request was sent. A cached page keeps the values of the
 * request that produced it, so a page requested before a mode write cannot
 * paint the pre-write mode when a later caller is served it from the cache.
 */
type IssuedSessionsListResult = SessionsListResult & {
  issueSeq: number
  approvalReadEpoch: number
}

const sessionCatalogRequests = new Map<string, CachedRequest<IssuedSessionsListResult>>()
let sessionCatalogSource: typeof window.clerum.rpc.listSessions | null = null

/** A server catalog page with the sequence number taken when it was requested. */
export type IssuedCatalogSessionsPage = CatalogSessionsPage & { issueSeq: number }
let remoteCacheScope = 'unknown'

/**
 * One monotonic clock for catalog requests and local renames, so the renderer
 * can tell whether a catalog page was requested before or after a rename
 * settled (#1091 A21).
 */
let catalogSequence = 0
export function nextCatalogSequence(): number {
  catalogSequence += 1
  return catalogSequence
}

/** The last catalog sequence handed out, without taking a new one. */
export function currentCatalogSequence(): number {
  return catalogSequence
}

/**
 * One catalog page, never cached. The sequence is taken before the request
 * leaves so a page orders against renames settled while it flew.
 */
export function listCatalogSessionsPage(
  query: CatalogSessionsQuery = {}
): Promise<IssuedCatalogSessionsPage> {
  const issueSeq = nextCatalogSequence()
  return window.clerum.catalog.listSessions(query).then(page => ({ ...page, issueSeq }))
}

function pruneExpiredSessionCatalogRequests(now = Date.now()): void {
  for (const [key, cached] of sessionCatalogRequests) {
    if (cached.expiresAt <= now) {
      sessionCatalogRequests.delete(key)
    }
  }
}

/**
 * Hook providing typed access to the chat persistence IPC layer.
 * All methods are stable (useCallback) and safe to use in dependency arrays.
 */
export function useChatStore() {
  const createChat = useCallback(
    // Options are forwarded only when given: hydration passes none, and its
    // bridge call stays exactly what it was.
    (agentRef: string, chatId: string, options?: ChatCreateOptions) =>
      options === undefined
        ? window.clerum.chat.create(agentRef, chatId)
        : window.clerum.chat.create(agentRef, chatId, options),
    []
  )
  const renameChat = useCallback(
    (agentRef: string, chatId: string, title: string, bindingGeneration: number) =>
      window.clerum.chat.rename(agentRef, chatId, title, bindingGeneration),
    []
  )
  const getBindingGeneration = useCallback(() => window.clerum.chat.getBindingGeneration(), [])
  const captureDeleteFence = useCallback(
    (expectedAuthorityScope: ChatAuthorityScope) =>
      window.clerum.chat.captureDeleteFence(expectedAuthorityScope),
    []
  )
  const deleteChat = useCallback(
    (agentRef: string, chatId: string, fence: ChatDeleteFence) =>
      window.clerum.chat.delete(agentRef, chatId, fence),
    []
  )
  const loadMessages = useCallback(
    (agentRef: string, chatId: string, limit?: number, offset?: number) =>
      window.clerum.chat.loadMessages(agentRef, chatId, limit, offset),
    []
  )
  const appendMessages = useCallback(
    (agentRef: string, chatId: string, messages: ChatMessage[]) =>
      window.clerum.chat.appendMessages(agentRef, chatId, messages),
    []
  )
  const upsertMessages = useCallback(
    (agentRef: string, chatId: string, messages: ChatMessage[]) =>
      window.clerum.chat.upsertMessages(agentRef, chatId, messages),
    []
  )
  const removeMessages = useCallback(
    (agentRef: string, chatId: string, messageIds: string[]) =>
      window.clerum.chat.removeMessages(agentRef, chatId, messageIds),
    []
  )
  const backfillCounters = useCallback(
    (agentRef: string, chatId: string, messages: ChatMessage[]) => {
      const backfill = window.clerum.chat.backfillCounters
      return typeof backfill === 'function'
        ? backfill(agentRef, chatId, messages)
        : Promise.resolve()
    },
    []
  )
  const replaceMessages = useCallback(
    (
      agentRef: string,
      chatId: string,
      messages: ChatMessage[],
      options?: ReplaceChatMessagesOptions
    ) =>
      options
        ? window.clerum.chat.replaceMessages(agentRef, chatId, messages, options)
        : window.clerum.chat.replaceMessages(agentRef, chatId, messages),
    []
  )
  const markUnreadTerminal = useCallback(
    (agentRef: string, chatId: string) => window.clerum.chat.markUnreadTerminal(agentRef, chatId),
    []
  )
  const clearUnreadTerminal = useCallback(
    (agentRef: string, chatId: string) => window.clerum.chat.clearUnreadTerminal(agentRef, chatId),
    []
  )
  const setLastActive = useCallback(
    (agentRef: string, chatId: string) => window.clerum.chat.setLastActive(agentRef, chatId),
    []
  )
  const getIndex = useCallback((agentRef: string) => window.clerum.chat.getIndex(agentRef), [])
  const reconcileServerSessions = useCallback(
    (
      agentRef: string,
      sessions: Array<{ chatId: string; lastActivityAt?: string; title?: string }>
    ) => window.clerum.chat.reconcileServerSessions(agentRef, sessions),
    []
  )
  const listTombstones = useCallback(() => window.clerum.chat.listTombstones(), [])

  const listCatalogSessions = useCallback(
    (query: CatalogSessionsQuery = {}) => listCatalogSessionsPage(query),
    []
  )
  const hideCatalogSessions = useCallback(
    (scope: ChatAuthorityScope, items: CatalogHideItem[]) =>
      window.clerum.catalog.hideSessions(scope, items),
    []
  )

  const listSessions = useCallback(
    (hostRef: string, query: SessionsListQuery = {}, options: { force?: boolean } = {}) => {
      const source = window.clerum.rpc.listSessions
      if (sessionCatalogSource !== source) {
        sessionCatalogRequests.clear()
        sessionCatalogSource = source
      }
      const key = [
        remoteCacheScope,
        hostRef,
        query.agent ?? '',
        query.limit ?? 'all',
        query.cursor ?? '',
      ].join(':')
      pruneExpiredSessionCatalogRequests()
      const cached = sessionCatalogRequests.get(key)
      if (!options.force && cached && cached.expiresAt > Date.now()) return cached.promise

      const issueSeq = nextCatalogSequence()
      const approvalReadEpoch = hostApprovalModeEpoch()
      const entry: CachedRequest<IssuedSessionsListResult> = {
        expiresAt: Date.now() + SESSION_CATALOG_TTL_MS,
        hostRef,
        promise: source(hostRef, undefined, query).then(
          result => ({ ...result, issueSeq, approvalReadEpoch }),
          error => {
            // An invalidation may have replaced this entry with a newer request
            // under the same key; only this request's own entry is evicted.
            if (sessionCatalogRequests.get(key) === entry) sessionCatalogRequests.delete(key)
            throw error
          }
        ),
      }
      sessionCatalogRequests.set(key, entry)
      return entry.promise
    },
    []
  )
  const loadSessionMessages = useCallback(
    (hostRef: string, agent: string, chatId: string, query: SessionMessagesQuery = {}) =>
      window.clerum.rpc.loadSessionMessages(hostRef, agent, chatId, undefined, query),
    []
  )
  const getContextBreakdown = useCallback(
    (hostRef: string, agent: string, chatId: string) =>
      window.clerum.rpc.getContextBreakdown(hostRef, agent, chatId),
    []
  )
  // #654 M12 — no cache layer here. `hostModelSelectionStore` owns request
  // deduplication AND revision ordering; a second TTL cache in front of it could
  // only serve a response fetched before a write, which is exactly the stale
  // revision the CAS must not be armed with. Both call sites already bypassed
  // it with `force: true`, so the layer had no reader left.
  const getHostModels = useCallback(
    (hostRef: string, chatId: string) => window.clerum.rpc.getHostModels(hostRef, chatId),
    []
  )
  const setHostModel = useCallback(
    (hostRef: string, chatId: string, model: string, expectedRevision?: number) =>
      window.clerum.rpc.setHostModel(hostRef, chatId, model, undefined, expectedRevision),
    []
  )
  // Spec 15 Fase B — propagate an explicit user rename to the server. In this app
  // hostRef === agent === agentRef (same key used by listSessions). Rejections
  // propagate so the pending-rename queue can branch on the HTTP status.
  const renameSession = useCallback(
    (agentRef: string, chatId: string, title: string) =>
      window.clerum.rpc.renameSession(agentRef, agentRef, chatId, title),
    []
  )
  const clearCachedRemoteData = useCallback(() => {
    sessionCatalogRequests.clear()
    sessionCatalogSource = null
  }, [])
  // F4: a catalog request issued before a Host hold carries the authority of
  // that moment. Dropping it when the Host is held keeps a reader that starts
  // after `verifyHostAccess` released the hold from sharing it.
  const invalidateSessionCatalog = useCallback((hostRef: string) => {
    for (const [key, cached] of sessionCatalogRequests) {
      if (cached.hostRef === hostRef) sessionCatalogRequests.delete(key)
    }
  }, [])
  const setRemoteCacheScope = useCallback((scope: string) => {
    if (remoteCacheScope === scope) return
    remoteCacheScope = scope
    sessionCatalogRequests.clear()
    // Pending selections are session-owned even though they are not remote
    // responses. Never carry an unpersisted model choice across logout, user,
    // or team boundaries where the same agent/chat identifiers may reappear.
    resetHostModelSelectionStore()
    resetHostApprovalModeStore()
  }, [])

  // --- Pending (unpersisted) model selections — R2 "Option A" (see the
  // header of `lib/hostModelIntentStore.ts`). Only UNPERSISTED selections are tracked:
  // a selection accepted by the runtime survives host suspension in the session
  // store and needs no piggybacking.
  const setPendingModel = useCallback((agentRef: string, chatId: string, model: string) => {
    setPendingModelIntent(agentRef, chatId, model)
    markHostModelSelectionChanged(agentRef, chatId)
  }, [])
  const getPendingModel = useCallback(
    (agentRef: string, chatId: string): string | undefined =>
      getPendingModelIntent(agentRef, chatId),
    []
  )
  const clearPendingModel = useCallback((agentRef: string, chatId: string) => {
    clearPendingModelIntent(agentRef, chatId)
    markHostModelSelectionChanged(agentRef, chatId)
  }, [])

  // --- Pre-chat (unpersisted, no chatId yet) model selection — R2 new-chat
  // composer selector. Keyed by agent alone; migrated to a `pendingModelByChat`
  // entry by the send path once the first send creates the chatId.
  const setPreChatModel = useCallback((agentRef: string, model: string) => {
    setPreChatModelIntent(agentRef, model)
    markHostModelSelectionChanged(agentRef, null)
  }, [])
  const getPreChatModel = useCallback(
    (agentRef: string): string | undefined => getPreChatModelIntent(agentRef),
    []
  )
  const clearPreChatModel = useCallback((agentRef: string) => {
    clearPreChatModelIntent(agentRef)
    markHostModelSelectionChanged(agentRef, null)
  }, [])

  return {
    createChat,
    renameChat,
    getBindingGeneration,
    captureDeleteFence,
    deleteChat,
    loadMessages,
    appendMessages,
    upsertMessages,
    removeMessages,
    replaceMessages,
    backfillCounters,
    markUnreadTerminal,
    clearUnreadTerminal,
    setLastActive,
    getIndex,
    reconcileServerSessions,
    listTombstones,
    listCatalogSessions,
    hideCatalogSessions,
    listSessions,
    loadSessionMessages,
    getContextBreakdown,
    getHostModels,
    setHostModel,
    renameSession,
    clearCachedRemoteData,
    invalidateSessionCatalog,
    setRemoteCacheScope,
    setPendingModel,
    getPendingModel,
    clearPendingModel,
    setPreChatModel,
    getPreChatModel,
    clearPreChatModel,
  }
}
