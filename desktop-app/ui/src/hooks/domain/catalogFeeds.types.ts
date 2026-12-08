import type { CatalogFeedChain, CatalogFeedRow } from '@lib/catalogFeedMerge.types'
import type { PendingRename } from '@lib/resolveSessionTitle'
import type { CatalogSessionItem, ChatTombstoneListing } from '../../../../src/types'
import type { IssuedCatalogSessionsPage } from '../useChatStore'

export type CatalogFeedKey = 'all' | `agent:${string}`

/**
 * What a facade load asked of its head. Opaque to the feeds: only the
 * controller reads it back when that head (or the view it stands for) settles.
 */
export interface CatalogFacadeIntent {
  rev: number
}

/** A head request that could not go out yet, with the intent it carries. */
export interface CatalogDeferredHead {
  forced: boolean
  facade: CatalogFacadeIntent | null
}

/** Identity of one head request; resolutions act only while it is the feed's. */
export interface CatalogHeadToken {
  generation: number
  scope: string
  forced: boolean
  facade: CatalogFacadeIntent | null
  issuedAt: number
  /** Host authority epochs captured when the request left. */
  epochs: ReadonlyMap<string, number>
}

export interface CatalogTailToken {
  generation: number
  scope: string
  chainId: number
  cursor: string
  issuedAt: number
  /** Host authority epochs captured when the request left. */
  epochs: ReadonlyMap<string, number>
}

/** A head that resolved before the tombstone mask was ready. */
export interface CatalogPendingHead {
  page: IssuedCatalogSessionsPage
  issuedAt: number
  epochs: ReadonlyMap<string, number>
  facade: CatalogFacadeIntent | null
}

export interface CatalogFeedState {
  key: CatalogFeedKey
  rows: CatalogFeedRow[]
  chain: CatalogFeedChain
  headState: 'idle' | 'loading' | 'loaded' | 'failed'
  headInFlight: CatalogHeadToken | null
  lastHeadIssueSeq: number
  lastHeadPublishedAt: number | null
  lastHeadAttemptAt: number | null
  headFailures: number
  tailInFlight: CatalogTailToken | null
  deferred: CatalogDeferredHead | null
  pendingHead: CatalogPendingHead | null
  brokenStreak: number
}

export interface CatalogLocalMask {
  generation: number
  ready: boolean
  tombstones: Set<string>
  /** Local index rows by key; painted until a head is published. */
  localRows: Map<string, CatalogFeedRow>
  /** The index entries those rows came from, by key, with the fields a row does not carry. */
  localEntries: Map<string, CatalogLocalEntry>
  /** Agents whose index could not be read; their rows are held back like a held Host's. */
  failedAgents: Set<string>
}

export interface CatalogLocalEntry {
  id: string
  title: string
  createdAt?: string
  updatedAt: string
  messageCount: number
  /** Activity aggregates the index persists, so the panel need not read transcripts. */
  errorCount?: number
  toolCallCount?: number
  unreadTerminal?: boolean
  lastTerminalAt?: string
  origin?: 'local'
  /** `updatedAt` is the server's activity (the entry was opened, not used, here). */
  updatedAtFromServer?: true
}

export interface CatalogLocalIndex {
  entries: ReadonlyArray<CatalogLocalEntry>
  deletedChatIds: readonly string[]
}

/** What one published head or tail brought, after the per-row filter. */
export interface CatalogPublication {
  key: CatalogFeedKey
  kind: 'head' | 'tail'
  items: readonly CatalogSessionItem[]
  issueSeq: number
  /** Wall clock when the request left. */
  issuedAt: number
  facade: CatalogFacadeIntent | null
}

export interface CatalogFeedsDeps {
  listCatalogSessions: (query: {
    agent?: string
    limit?: number
    cursor?: string
  }) => Promise<IssuedCatalogSessionsPage>
  listTombstones: () => Promise<ChatTombstoneListing>
  readLocalIndex: (agentRef: string) => Promise<CatalogLocalIndex>
  getAgentNames: () => readonly string[]
  isHostAccessBlocked: (agentRef: string) => boolean
  getHostAuthorityEpoch: (agentRef: string) => number
  /** Chats this device deleted, beyond the mask (the delete path writes them). */
  isDeletedLocally: (agentRef: string, chatId: string) => boolean
  getActiveChatKey: () => string | null
  renameState: (agent: string, chatId: string, issueSeq: number) => PendingRename
  placeholderFor: (chatId: string) => string
  /**
   * Called on every change of authority scope, before any request of the new
   * scope leaves: a catalog page requested under the old scope must not seed
   * the session state machine of the new one.
   */
  raiseSnapshotFloor: () => void
  onPublish: (publication: CatalogPublication) => void
  /** A facade intent that settled against the published view, without a head. */
  onFacadeSettled: (key: CatalogFeedKey, facade: CatalogFacadeIntent) => void
  /** A head of the current scope failed (not a 429). */
  onHeadFailure: (key: CatalogFeedKey, error: unknown) => void
  onChange: () => void
  now: () => number
  setTimer: (callback: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

export interface CatalogFeedView {
  rows: CatalogFeedRow[]
  loading: boolean
  headState: CatalogFeedState['headState']
  hasMore: boolean
  loadingMore: boolean
  canPaginate: boolean
  failureRow: 'broken' | 'tail' | null
  retryAfterVersion: number
  loadMore: () => void
  retryTail: () => void
  refresh: (options?: { forced?: boolean }) => void
}
