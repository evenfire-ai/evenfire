import type {
  CatalogFeedChain,
  CatalogFeedRow,
  CatalogFeedViewRow,
} from '@lib/catalogFeedMerge.types'
import type { PendingRenameView, SettledRename } from '@lib/resolveSessionTitle'
import type {
  CatalogSessionItem,
  ChatAuthorityScope,
  ChatServerAcknowledgement,
  ChatTombstoneListing,
} from '../../../../src/types'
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
  /** The unread flag this device set on a chat, by key; kept as long as the mask. */
  unreadWrites: Map<string, CatalogUnreadWrite>
  /** The issue order of the last index read applied, by agent. */
  appliedIssue: Map<string, number>
  /**
   * Chats born here that a page proved the server took (listed with messages)
   * while the index did not say so, by key. Their mark was sent to main once;
   * rows read from the index count them as acknowledged.
   */
  acknowledged: Set<string>
}

/**
 * The last unread flag this device set on a chat and the disk writes behind
 * it. A local index read older than the flag, or issued while the flag was
 * still being written, cannot say anything about it: the index may predate the
 * write.
 */
export interface CatalogUnreadWrite {
  /** Engine order of the last mutation. */
  seq: number
  /** Disk writes of the flag not answered yet. */
  pending: number
  /** What the list shows: the last mutation, or a local read accepted after it. */
  value: boolean
  /** A write of the current batch was rejected; the disk is read again once the batch settles. */
  rejected: boolean
}

/** Captured when a local index read leaves, and judged when it lands. */
export interface CatalogLocalReadToken {
  /** The mask the read was issued for; a read for another mask changes nothing. */
  mask: CatalogLocalMask
  /**
   * Engine-wide issue order of the read. Main answers index reads in any order:
   * an agent's mask takes a read only if no read issued after it was applied.
   */
  issue: number
  /** Unread mutations issued before the read. */
  seq: number
  /** Chats with an unread write in flight when the read left. */
  pending: ReadonlySet<string>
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
  /** The server took a turn of this chat (main writes it into the index). */
  serverAcknowledged?: true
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
  /** The user's rename of the chat still waiting for the server, or null. */
  pendingRename: (agent: string, chatId: string) => PendingRenameView | null
  /** The user's last rename of the chat the server confirmed, or null. */
  settledRename: (agent: string, chatId: string) => SettledRename | null
  placeholderFor: (chatId: string) => string
  /** Records in the local index that the server took a turn of these chats. */
  markServerAcknowledged: (
    scope: ChatAuthorityScope,
    marks: ChatServerAcknowledgement[]
  ) => Promise<void>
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
  rows: CatalogFeedViewRow[]
  loading: boolean
  headState: CatalogFeedState['headState']
  hasMore: boolean
  loadingMore: boolean
  canPaginate: boolean
  /**
   * `head`: no head ever published and none in flight; only a forced head
   * retries it (`refresh({ forced: true })`), `retryTail` has no cursor to use.
   */
  failureRow: 'broken' | 'head' | 'tail' | null
  retryAfterVersion: number
  loadMore: () => void
  retryTail: () => void
  refresh: (options?: { forced?: boolean }) => void
}
