import type { SessionTitleSources, TitleSource } from '@lib/resolveSessionTitle'
import type { CatalogSessionItem } from '../../../src/types'

/**
 * A stored row keeps the sources of its title, never a resolved title: the
 * engine resolves it on every read (`CatalogFeedViewRow`).
 */
export interface CatalogFeedRow extends SessionTitleSources {
  agent: string
  chatId: string
  /** max(local, server) activity in ms; null for a provisional row not yet seen. */
  lastActivityAt: number | null
  /**
   * The chain whose page brought or confirmed the row, or null. A row is in the
   * feed's current chain only when this equals `chain.id`: a row kept by row 3
   * keeps the id of an older chain.
   */
  chainId: number | null
  /** The server's activity as reported; only meaningful while in chain. */
  serverActivityAt: number | null
  /** Last local activity stamp (sending, a new chat), in ms. */
  localActivityAt: number | null
  /** Catalog request sequence taken with that stamp. */
  localActivitySeq: number | null
  /** The chat was created on this device. */
  origin: 'local' | null
  /**
   * The server took a turn of this chat: the local index says so, or a catalog
   * page listed it with messages. A chat created here without it is a draft.
   */
  serverAcknowledged: boolean
  messageCount: number
  unreadTerminal: boolean
  lastTerminalAt: string | null
  provisional: boolean
}

export interface CatalogFeedChain {
  id: number
  status: 'none' | 'open' | 'end' | 'broken'
  /** Non-null exactly while `status` is 'open'. */
  cursor: string | null
  /** Stops auto-paging until a retry or the next published head. */
  tailError: boolean
}

export interface CatalogFeedPage {
  /** Items that passed the feed's filters, in server order. */
  items: readonly CatalogSessionItem[]
  nextCursor?: string
}

export interface CatalogFeedMergeOptions {
  /** Catalog request sequence the page was issued with. */
  issueSeq: number
  /**
   * Agents the page could not speak for (held, or outside the access list). On a
   * head only their out-of-chain rows are kept (row 3); their rows of the
   * replaced chain follow row 5 and are dropped, so a held agent's confirmed chats
   * leave the feed until a head forced on its release brings them back.
   */
  filteredAgents: ReadonlySet<string>
  /** `${agent}:${chatId}` of the active chat, only for its own agent's feed. */
  activeKey: string | null
  now: number
  /** Module-wide chain counter; only called for a head. */
  nextChainId: () => number
}

/** A row as the engine's reads return it: its title resolved, with the source. */
export interface CatalogFeedViewRow extends CatalogFeedRow {
  title: string
  titleSource: TitleSource
}

export interface CatalogFeedMergeResult {
  rows: CatalogFeedRow[]
  chain: CatalogFeedChain
}
