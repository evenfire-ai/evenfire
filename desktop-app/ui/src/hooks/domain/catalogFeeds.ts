import {
  CATALOG_HEAD_COOLDOWN_MAX_MS,
  CATALOG_HEAD_COOLDOWN_MS,
  CATALOG_PAGE_LIMIT,
  CATALOG_RETRY_AFTER_FLOOR_MS,
  CATALOG_TOMBSTONE_RETRY_BASE_MS,
  CATALOG_TOMBSTONE_RETRY_MAX_MS,
} from '@constants/sessionCatalog'
import {
  catalogRetryAfterMs,
  isCatalogRateLimited,
  isTerminalCatalogCursorError,
} from '@lib/catalogErrors'
import {
  catalogFeedRowKey,
  compareCatalogFeedRows,
  isLocalOnlyCandidate,
  mergeCatalogFeedPage,
} from '@lib/catalogFeedMerge'
import type { CatalogFeedRow, CatalogFeedViewRow } from '@lib/catalogFeedMerge.types'
import { resolveSessionTitle } from '@lib/resolveSessionTitle'
import { CATALOG_HIDE_BATCH_MAX } from '../../../../src/sessionCatalogLimits'
import type {
  CatalogSessionItem,
  ChatAuthorityScope,
  ChatServerAcknowledgement,
  ChatTombstoneListing,
} from '../../../../src/types'
import { type IssuedCatalogSessionsPage, nextCatalogSequence } from '../useChatStore'
import type {
  CatalogDeferredHead,
  CatalogFacadeIntent,
  CatalogFeedKey,
  CatalogFeedState,
  CatalogFeedView,
  CatalogFeedsDeps,
  CatalogHeadToken,
  CatalogLocalEntry,
  CatalogLocalIndex,
  CatalogLocalMask,
  CatalogLocalReadToken,
  CatalogTailToken,
  CatalogUnreadWrite,
} from './catalogFeeds.types'

/**
 * Paged feeds of the session catalog for the chat list: `all` and one per
 * agent. Each feed holds rows, a cursor chain and its head/tail requests; the
 * controller owns which feeds are mounted and maps rows for its consumers.
 *
 * Every request carries a token (generation and scope for the authority scope,
 * the object itself for the feed). A resolution only touches the feed while its
 * token is still the one the feed wrote, so a late answer from another scope,
 * another chain or a feed that was removed and created again changes nothing.
 *
 * One gate decides when a head can leave: the feed is mounted, menu data is
 * loaded, the rate-limit window has passed and no head of the feed is in
 * flight. A trigger that meets a closed gate leaves its intent (forced, facade)
 * in `deferred`; every point that can open the gate drains it.
 */

let chainCounter = 0

/** Module-wide so a feed created again never reuses the id of a tail in flight. */
export function nextChainId(): number {
  chainCounter += 1
  return chainCounter
}

function agentOfFeed(key: CatalogFeedKey): string | null {
  return key === 'all' ? null : key.slice('agent:'.length)
}

function feedIncludes(key: CatalogFeedKey, agent: string): boolean {
  return key === 'all' || key === `agent:${agent}`
}

function emptyChain(): CatalogFeedState['chain'] {
  return { id: nextChainId(), status: 'none', cursor: null, tailError: false }
}

function newFeedState(key: CatalogFeedKey): CatalogFeedState {
  return {
    key,
    rows: [],
    chain: emptyChain(),
    headState: 'idle',
    headInFlight: null,
    lastHeadIssueSeq: 0,
    lastHeadPublishedAt: null,
    lastHeadAttemptAt: null,
    headFailures: 0,
    tailInFlight: null,
    deferred: null,
    pendingHead: null,
    brokenStreak: 0,
  }
}

function newMask(generation: number): CatalogLocalMask {
  return {
    generation,
    ready: false,
    tombstones: new Set(),
    localRows: new Map(),
    localEntries: new Map(),
    failedAgents: new Set(),
    unreadWrites: new Map(),
    appliedIssue: new Map(),
    acknowledged: new Set(),
  }
}

function parseInstant(value: string | undefined): number | null {
  if (value === undefined) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function maxOrNull(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.max(a, b)
}

function laterInstant(a: string | null, b: string | null): string | null {
  if (a === null) return b
  if (b === null) return a
  return (parseInstant(b) ?? 0) > (parseInstant(a) ?? 0) ? b : a
}

function localRowFrom(agent: string, entry: CatalogLocalEntry): CatalogFeedRow {
  const updatedAt = parseInstant(entry.updatedAt)
  return {
    agent,
    chatId: entry.id,
    // The index title is read from the mask when the row is resolved.
    serverTitle: null,
    serverTitleSeq: null,
    lastActivityAt: updatedAt,
    chainId: null,
    serverActivityAt: null,
    // A hydrated entry carries the server's activity: counting it as local would
    // make an opened session a candidate that outlives the head on every re-read.
    localActivityAt: entry.updatedAtFromServer === true ? null : updatedAt,
    localActivitySeq: null,
    origin: entry.origin ?? null,
    serverAcknowledged: entry.serverAcknowledged === true,
    messageCount: entry.messageCount,
    unreadTerminal: entry.unreadTerminal ?? false,
    lastTerminalAt: entry.lastTerminalAt ?? null,
    provisional: false,
  }
}

/**
 * The local index only adds what this device knows; server fields stay. The
 * unread flag is the index's, not an OR with the row: the catalog never reports
 * it, and a flag this device changed later is laid over by the caller.
 */
function withLocalFields(row: CatalogFeedRow, local: CatalogFeedRow): CatalogFeedRow {
  return {
    ...row,
    localActivityAt: maxOrNull(row.localActivityAt, local.localActivityAt),
    lastActivityAt: maxOrNull(row.lastActivityAt, local.lastActivityAt),
    unreadTerminal: local.unreadTerminal,
    lastTerminalAt: laterInstant(row.lastTerminalAt, local.lastTerminalAt),
    origin: row.origin ?? local.origin ?? null,
    serverAcknowledged: row.serverAcknowledged || local.serverAcknowledged,
  }
}

export interface CatalogFeeds {
  enterScope: (scope: {
    generation: number
    scope: string
    sameUser: boolean
    /** The identity this scope's local index belongs to, for the marks sent to main. */
    authorityScope: ChatAuthorityScope
  }) => void
  /** Signed out: every feed and the mask empty, nothing is requested until a scope is entered. */
  leaveScope: () => void
  setLoadMenuData: (loaded: boolean) => void
  mountFeed: (key: CatalogFeedKey) => () => void
  requestHead: (
    key: CatalogFeedKey,
    trigger?: { forced?: boolean; facade?: CatalogFacadeIntent | null }
  ) => void
  /** Hosts whose hold was lifted: their rows come back through a forced head. */
  releaseHosts: (agents: readonly string[]) => void
  /** The access list changed: rows of removed agents go, mounted feeds reload. */
  agentNamesChanged: () => void
  loadMore: (key: CatalogFeedKey) => void
  retryTail: (key: CatalogFeedKey) => void
  visibleRows: (key: CatalogFeedKey) => CatalogFeedViewRow[]
  catalogFeed: (key: CatalogFeedKey) => CatalogFeedView
  /** Read-only view of the internal state, for the controller's projections. */
  feedState: (key: CatalogFeedKey) => Readonly<CatalogFeedState> | undefined
  mask: () => Readonly<CatalogLocalMask>
  retryAfterUntil: () => number | null
  /** Local activity on a chat: stamps it and lists it in every feed that holds its agent. */
  bumpActivity: (agent: string, chatId: string, at: number) => void
  /** A chat created on this device. */
  appendNewEntry: (agent: string, meta: CatalogLocalEntry) => void
  /** A server session opened here; joins only its agent's feed when missing. */
  upsertHydratedEntry: (agent: string, meta: CatalogLocalEntry, title: string) => void
  /**
   * Reads the agent's local index again, once for the event that asks: its
   * entries (titles written to disk) reach the lists through the mask. A failed
   * read is retried by the next event that asks; a read issued for another
   * scope or mask is dropped when it lands.
   */
  refreshLocalIndex: (agent: string) => void
  /** Whether a rename of this device (or its rollback) titled the chat in this scope. */
  hasLocalTitle: (agent: string, chatId: string) => boolean
  /** A row for a chat opened before its feed lists it. */
  upsertProvisionalEntry: (agent: string, chatId: string, title: string) => void
  applyTitle: (agent: string, chatId: string, title: string) => void
  /**
   * A hidden terminal flagged the chat; `write` is the disk write of the flag.
   * A rejected write makes the list read the disk again once the chat's writes
   * settle: the disk decides.
   */
  markUnread: (agent: string, chatId: string, write: Promise<unknown>) => void
  /** The chat was opened; `write` as for `markUnread`. */
  clearUnread: (agent: string, chatId: string, write: Promise<unknown>) => void
  /** A chat deleted here: out of every feed and into the scope's tombstone mask. */
  removeRow: (agent: string, chatId: string) => void
  /** A revoked host: its rows leave every feed until a head brings them back. */
  hideAgent: (agent: string) => void
  /** Call before each read of a local index whose result goes to `facadeMerged`. */
  beginLocalRead: () => CatalogLocalReadToken
  /** Folds a facade's local index into the feeds and returns the facade's view. */
  facadeMerged: (
    agent: string,
    index: CatalogLocalIndex,
    token: CatalogLocalReadToken
  ) => CatalogFeedViewRow[]
  /** The server's activity for a chat, from any feed that lists it in chain. */
  serverActivityAt: (agent: string, chatId: string) => number | null
  /** The catalog's title for a chat, from any feed that lists it in chain. */
  catalogTitle: (agent: string, chatId: string) => string | null
  /**
   * Terminal: requests still in flight settle without effect and every later
   * call is a no-op. A consumer that mounts again creates a new engine.
   */
  dispose: () => void
}

export function createCatalogFeeds(deps: CatalogFeedsDeps): CatalogFeeds {
  const feeds = new Map<CatalogFeedKey, CatalogFeedState>()
  // Counted per key, not per feed: a feed that the access list drops and adds
  // back is a new object, and its consumers are still mounted.
  const mountCounts = new Map<CatalogFeedKey, number>()
  const isMounted = (key: CatalogFeedKey) => (mountCounts.get(key) ?? 0) > 0
  let disposed = false
  let generation = -1
  let scope = ''
  // Taken when the scope starts, not when a mark leaves: the controller's view
  // of the identity changes on render, before the scope it belongs to.
  let authorityScope: ChatAuthorityScope | null = null
  let loadMenuData = false
  let mask = newMask(generation)
  let knownAgentNames: string[] = []
  let retryAfterUntil: number | null = null
  let retryAfterTimer: unknown = null
  let retryAfterVersion = 0
  let tombstoneTimer: unknown = null
  let tombstoneAttempt = 0
  // The access list a scope starts with is only trusted once menu data loaded:
  // until then it may still be the previous identity's agents.
  let localReadPending = false
  let unreadSeq = 0
  // The title of the user's last rename of each chat, or of its rollback, by
  // agent and chat, shared by every feed: a feed that gets the row later (a
  // tail, a copy) shows it too. Nothing else writes it: other local titles
  // (a new chat's, a hydration's, the first-turn auto-title) are on disk and
  // read from the index, and a navigation's title only echoes what a list
  // showed. It lives as long as the scope; a deleted chat or an agent that
  // leaves the access list drops its entries.
  let localTitles = new Map<string, Map<string, string>>()
  // Issue order of local index reads; see `CatalogLocalReadToken.issue`.
  let readIssue = 0

  const localTitleOf = (_feed: CatalogFeedKey | null, agent: string, chatId: string) =>
    localTitles.get(agent)?.get(chatId) ?? null

  /**
   * Its own guard, not the rows' `mayWrite`: the titles outlive the rows of a
   * held host, so a hold must not drop a write (a rollback landing during the
   * hold would leave the refused title). An agent outside the access list must
   * not get one back from a writer that was still in flight when it left.
   */
  const mayWriteLocalTitle = (agent: string, chatId: string) =>
    !disposed &&
    generation >= 0 &&
    deps.getAgentNames().includes(agent) &&
    !isTombstoned(agent, chatId)

  const writeLocalTitle = (agent: string, chatId: string, title: string) => {
    if (!title || !mayWriteLocalTitle(agent, chatId)) return
    const titles = localTitles.get(agent) ?? new Map<string, string>()
    titles.set(chatId, title)
    localTitles.set(agent, titles)
  }

  const isCurrent = (token: { generation: number; scope: string }) =>
    token.generation === generation && token.scope === scope

  const ownsHead = (feed: CatalogFeedState, token: CatalogHeadToken) =>
    feeds.get(feed.key) === feed && feed.headInFlight === token

  const isTombstoned = (agent: string, chatId: string) =>
    mask.tombstones.has(`${agent}:${chatId}`) || deps.isDeletedLocally(agent, chatId)

  const hasPublishedHead = (feed: CatalogFeedState) => feed.lastHeadPublishedAt !== null

  const inCooldown = (feed: CatalogFeedState) => {
    const last = maxOrNull(feed.lastHeadPublishedAt, feed.lastHeadAttemptAt)
    if (last === null) return false
    const cooldown = Math.min(
      CATALOG_HEAD_COOLDOWN_MS * 2 ** feed.headFailures,
      CATALOG_HEAD_COOLDOWN_MAX_MS
    )
    return deps.now() - last < cooldown
  }

  const windowOpen = () => retryAfterUntil === null || deps.now() >= retryAfterUntil

  /** An agent feed whose agent left the access list must not query it. */
  const isListed = (key: CatalogFeedKey) => {
    const agent = agentOfFeed(key)
    return agent === null || deps.getAgentNames().includes(agent)
  }

  const gateOpen = (feed: CatalogFeedState) =>
    isListed(feed.key) &&
    isMounted(feed.key) &&
    loadMenuData &&
    windowOpen() &&
    feed.headInFlight === null

  const closedOnlyByWindow = (feed: CatalogFeedState) =>
    !windowOpen() && isMounted(feed.key) && loadMenuData && feed.headInFlight === null

  const accumulate = (feed: CatalogFeedState, intent: CatalogDeferredHead) => {
    feed.deferred = {
      forced: (feed.deferred?.forced ?? false) || intent.forced,
      facade: intent.facade ?? feed.deferred?.facade ?? null,
    }
  }

  const canPaginate = (feed: CatalogFeedState) =>
    feed.headState === 'loaded' &&
    feed.chain.status === 'open' &&
    feed.tailInFlight === null &&
    !feed.chain.tailError &&
    windowOpen()

  /**
   * The title a row shows, from its sources, the user's renames and the local
   * index as the mask last read it. `indexTitle` overrides the mask for rows
   * built from an index read the mask may not hold.
   */
  const resolveRow = (
    feedKey: CatalogFeedKey | null,
    row: CatalogFeedRow,
    indexTitle?: string | null
  ): CatalogFeedViewRow => {
    const resolved = resolveSessionTitle({
      row,
      localTitle: localTitleOf(feedKey, row.agent, row.chatId),
      pending: deps.pendingRename(row.agent, row.chatId),
      settled: deps.settledRename(row.agent, row.chatId),
      indexTitle:
        indexTitle !== undefined
          ? indexTitle
          : (mask.localEntries.get(catalogFeedRowKey(row))?.title ?? null),
      placeholder: deps.placeholderFor(row.chatId),
    })
    return { ...row, title: resolved.title, titleSource: resolved.source }
  }

  const visibleRows = (key: CatalogFeedKey): CatalogFeedViewRow[] => {
    const feed = feeds.get(key)
    if (!feed) return []
    const names = new Set(deps.getAgentNames())
    return feed.rows
      .filter(
        row =>
          names.has(row.agent) &&
          !deps.isHostAccessBlocked(row.agent) &&
          !mask.failedAgents.has(row.agent) &&
          !isTombstoned(row.agent, row.chatId)
      )
      .map(row => resolveRow(key, row))
  }

  /** Step 3 of a page: what this page may say, judged with today's authority. */
  const filterPage = (
    items: readonly CatalogSessionItem[],
    epochs: ReadonlyMap<string, number>
  ) => {
    const names = new Set(deps.getAgentNames())
    const kept: CatalogSessionItem[] = []
    const filteredAgents = new Set<string>()
    for (const item of items) {
      if (
        !names.has(item.agent) ||
        deps.isHostAccessBlocked(item.agent) ||
        mask.failedAgents.has(item.agent)
      ) {
        filteredAgents.add(item.agent)
        continue
      }
      if (epochs.get(item.agent) !== deps.getHostAuthorityEpoch(item.agent)) continue
      if (isTombstoned(item.agent, item.chatId)) continue
      kept.push(item)
    }
    return { kept, filteredAgents }
  }

  const mergeOptions = (
    feed: CatalogFeedState,
    issueSeq: number,
    filteredAgents: ReadonlySet<string>
  ) => {
    const agent = agentOfFeed(feed.key)
    const active = deps.getActiveChatKey()
    return {
      issueSeq,
      filteredAgents,
      activeKey: agent !== null && active?.startsWith(`${agent}:`) ? active : null,
      now: deps.now(),
      nextChainId,
    }
  }

  const setRetryWindow = (error: unknown) => {
    const wait = Math.max(catalogRetryAfterMs(error) ?? 0, CATALOG_RETRY_AFTER_FLOOR_MS)
    const until = deps.now() + wait
    if (retryAfterUntil !== null && retryAfterUntil >= until) return
    retryAfterUntil = until
    armRetryAfterTimer()
  }

  const armRetryAfterTimer = () => {
    if (retryAfterTimer !== null) deps.clearTimer(retryAfterTimer)
    retryAfterTimer = deps.setTimer(
      onRetryAfterTimer,
      Math.max(0, (retryAfterUntil ?? 0) - deps.now())
    )
  }

  const onRetryAfterTimer = () => {
    retryAfterTimer = null
    if (!windowOpen()) {
      armRetryAfterTimer()
      return
    }
    for (const feed of feeds.values()) if (isMounted(feed.key)) drain(feed)
    retryAfterVersion += 1
    deps.onChange()
  }

  const clearRetryWindow = () => {
    if (retryAfterTimer !== null) deps.clearTimer(retryAfterTimer)
    retryAfterTimer = null
    retryAfterUntil = null
  }

  const publishHead = (
    feed: CatalogFeedState,
    page: IssuedCatalogSessionsPage,
    issuedAt: number,
    epochs: ReadonlyMap<string, number>,
    facade: CatalogFacadeIntent | null
  ) => {
    // Identity already keeps an older head of this feed out; this only guards
    // against a page of an older request slipping in some other way.
    feed.pendingHead = null
    if (page.issueSeq <= feed.lastHeadIssueSeq) return
    const { kept, filteredAgents } = filterPage(page.items, epochs)
    const merged = mergeCatalogFeedPage(
      feed.rows,
      feed.chain,
      feed.brokenStreak,
      { items: kept, nextCursor: page.nextCursor },
      'head',
      mergeOptions(feed, page.issueSeq, filteredAgents)
    )
    feed.rows = overlayPage(merged.rows, kept)
    feed.chain = merged.chain
    feed.tailInFlight = null
    feed.headState = 'loaded'
    feed.lastHeadPublishedAt = deps.now()
    feed.headFailures = 0
    feed.lastHeadIssueSeq = page.issueSeq
    recordAcknowledgements([feed])
    deps.onPublish({
      key: feed.key,
      kind: 'head',
      items: kept,
      issueSeq: page.issueSeq,
      issuedAt,
      facade,
    })
  }

  const captureEpochs = () =>
    new Map(deps.getAgentNames().map(agent => [agent, deps.getHostAuthorityEpoch(agent)]))

  const launchHead = (feed: CatalogFeedState, intent: CatalogDeferredHead) => {
    if (disposed) return
    const token: CatalogHeadToken = {
      generation,
      scope,
      forced: intent.forced,
      facade: intent.facade,
      issuedAt: deps.now(),
      epochs: captureEpochs(),
    }
    feed.headInFlight = token
    feed.lastHeadAttemptAt = deps.now()
    if (feed.headState === 'idle') feed.headState = 'loading'
    const agent = agentOfFeed(feed.key)
    const query =
      agent === null ? { limit: CATALOG_PAGE_LIMIT } : { agent, limit: CATALOG_PAGE_LIMIT }
    deps.onChange()
    void deps
      .listCatalogSessions(query)
      .then(
        page => onHeadPage(feed, token, page),
        error => onHeadError(feed, token, error)
      )
      .finally(() => {
        if (disposed || !ownsHead(feed, token)) return
        feed.headInFlight = null
        drain(feed)
        deps.onChange()
      })
  }

  const onHeadPage = (
    feed: CatalogFeedState,
    token: CatalogHeadToken,
    page: IssuedCatalogSessionsPage
  ) => {
    if (!isCurrent(token) || !ownsHead(feed, token)) return
    if (!mask.ready) {
      feed.pendingHead = {
        page,
        issuedAt: token.issuedAt,
        epochs: token.epochs,
        facade: token.facade ?? feed.pendingHead?.facade ?? null,
      }
      return
    }
    publishHead(feed, page, token.issuedAt, token.epochs, token.facade)
  }

  const onHeadError = (feed: CatalogFeedState, token: CatalogHeadToken, error: unknown) => {
    if (!isCurrent(token)) return
    if (isCatalogRateLimited(error)) {
      // The window is the user's, so any head of this scope sets it.
      setRetryWindow(error)
      if (!ownsHead(feed, token)) return
      const facade = feed.deferred?.facade ?? token.facade
      if (token.forced || facade !== null) accumulate(feed, { forced: token.forced, facade })
      // The 429 of a feed's first head: it goes out again when the window ends.
      else if (!hasPublishedHead(feed)) accumulate(feed, { forced: false, facade: null })
      return
    }
    if (!ownsHead(feed, token)) return
    feed.headFailures += 1
    deps.onHeadFailure(feed.key, error)
    if (token.forced) {
      if (hasPublishedHead(feed)) {
        feed.chain = { ...feed.chain, status: 'broken', cursor: null }
      } else if (feed.pendingHead !== null) {
        // Like a 429: a facade this head carried must not be lost with it.
        accumulate(feed, { forced: true, facade: feed.deferred?.facade ?? token.facade })
      } else {
        feed.headState = 'failed'
      }
      return
    }
    if (!hasPublishedHead(feed) && feed.pendingHead === null) feed.headState = 'failed'
  }

  const drain = (feed: CatalogFeedState) => {
    const intent = feed.deferred
    if (intent === null || disposed) return
    if (feed.pendingHead !== null && !mask.ready) {
      // A head sent now could only come back as the pending head again, and
      // publishing that head drains this feed anyway. Draining here instead
      // re-sent a failing forced head on every settle: a loop at network speed
      // while the tombstone listing was backing off. The facade does move, so
      // the newest one is the one the published head settles.
      feed.pendingHead.facade = intent.facade ?? feed.pendingHead.facade
      feed.deferred = intent.forced ? { forced: true, facade: null } : null
      return
    }
    if (!gateOpen(feed)) return
    if (!intent.forced && intent.facade === null && inCooldown(feed) && feed.headFailures > 0) {
      // A plain trigger kept through a window does not skip a failed head's
      // back-off: with the catalog down, an alt-tab is not a request.
      feed.deferred = null
      return
    }
    if (!intent.forced && inCooldown(feed)) {
      if (hasPublishedHead(feed)) {
        feed.deferred = null
        if (intent.facade !== null) deps.onFacadeSettled(feed.key, intent.facade)
        return
      }
      if (feed.pendingHead !== null) {
        feed.deferred = null
        feed.pendingHead.facade = intent.facade ?? feed.pendingHead.facade
        return
      }
    }
    feed.deferred = null
    launchHead(feed, intent)
  }

  const requestHead: CatalogFeeds['requestHead'] = (key, trigger = {}) => {
    const feed = feeds.get(key)
    if (!feed || generation < 0) return
    const intent: CatalogDeferredHead = {
      forced: trigger.forced ?? false,
      facade: trigger.facade ?? null,
    }
    if (loadMenuData && deps.getAgentNames().length === 0) {
      // Nothing the server could list would survive the projection. A facade
      // still settles, against the empty view, so its caller can let go of it.
      const facade = intent.facade ?? feed.deferred?.facade ?? null
      feed.headState = 'loaded'
      feed.deferred = null
      if (facade !== null) deps.onFacadeSettled(key, facade)
      deps.onChange()
      return
    }
    if (!isListed(key)) {
      // Its agent left the access list: nothing to ask, and nothing to keep
      // for later. A facade settles against the view the projection empties.
      const facade = intent.facade ?? feed.deferred?.facade ?? null
      feed.deferred = null
      if (facade !== null) deps.onFacadeSettled(key, facade)
      return
    }
    if (!gateOpen(feed)) {
      if (intent.forced || intent.facade !== null) accumulate(feed, intent)
      // A feed that never published waits for the window to end instead of
      // showing "loading" until a later trigger: nothing else would ask again.
      else if (!hasPublishedHead(feed) && closedOnlyByWindow(feed)) accumulate(feed, intent)
      return
    }
    if (!intent.forced && inCooldown(feed)) {
      if (intent.facade === null) return
      if (hasPublishedHead(feed)) deps.onFacadeSettled(key, intent.facade)
      else if (feed.pendingHead !== null) feed.pendingHead.facade = intent.facade
      return
    }
    const deferred = feed.deferred
    feed.deferred = null
    launchHead(feed, {
      forced: intent.forced || (deferred?.forced ?? false),
      facade: intent.facade ?? deferred?.facade ?? null,
    })
  }

  const publishPendingHeads = () => {
    for (const feed of feeds.values()) {
      const pending = feed.pendingHead
      if (pending === null) continue
      publishHead(feed, pending.page, pending.issuedAt, pending.epochs, pending.facade)
      drain(feed)
    }
  }

  const scheduleTombstoneRetry = (forGeneration: number) => {
    const delay = Math.min(
      CATALOG_TOMBSTONE_RETRY_BASE_MS * 2 ** tombstoneAttempt,
      CATALOG_TOMBSTONE_RETRY_MAX_MS
    )
    tombstoneAttempt += 1
    tombstoneTimer = deps.setTimer(() => {
      tombstoneTimer = null
      if (forGeneration === generation) readTombstones(forGeneration)
    }, delay)
  }

  const readTombstones = (forGeneration: number) => {
    const forScope = scope
    deps.listTombstones().then(
      listing => onTombstones(forGeneration, forScope, listing),
      () => {
        if (forGeneration !== generation || forScope !== scope) return
        scheduleTombstoneRetry(forGeneration)
      }
    )
  }

  const onTombstones = (forGeneration: number, forScope: string, listing: ChatTombstoneListing) => {
    if (forGeneration !== generation || forScope !== scope) return
    // Joined, never replaced: a listing read before a deletion was saved must
    // not take that deletion out of the mask.
    for (const { agent, chatId } of listing.tombstones) mask.tombstones.add(`${agent}:${chatId}`)
    const recovered = [...mask.failedAgents].filter(agent => !listing.failedAgents.includes(agent))
    mask.failedAgents = new Set(listing.failedAgents)
    const wasReady = mask.ready
    mask.ready = true
    if (!wasReady) publishPendingHeads()
    if (mask.failedAgents.size > 0) scheduleTombstoneRetry(forGeneration)
    else tombstoneAttempt = 0
    if (wasReady && recovered.length > 0) {
      for (const feed of feeds.values()) {
        if (isMounted(feed.key)) requestHead(feed.key, { forced: true })
      }
    }
    deps.onChange()
  }

  /** The flag this device set on the chat, over whatever the row carries. */
  const withUnreadWrite = (row: CatalogFeedRow): CatalogFeedRow => {
    const write = mask.unreadWrites.get(catalogFeedRowKey(row))
    return write === undefined || write.value === row.unreadTerminal
      ? row
      : { ...row, unreadTerminal: write.value }
  }

  /**
   * What this device knows of a row: the local index, then the unread flag it
   * set. The same for a row the index adds and for a row a page brings, so the
   * list does not depend on whether the index or the page lands first.
   */
  const overlayLocal = (row: CatalogFeedRow): CatalogFeedRow => {
    const local = mask.localRows.get(catalogFeedRowKey(row))
    return withUnreadWrite(withAcknowledgement(local ? withLocalFields(row, local) : row))
  }

  /**
   * The local index keeps what the disk says; a mark this scope sent to main
   * counts as well, since the index read may predate its write.
   */
  const withAcknowledgement = (row: CatalogFeedRow): CatalogFeedRow =>
    row.serverAcknowledged || !mask.acknowledged.has(catalogFeedRowKey(row))
      ? row
      : { ...row, serverAcknowledged: true }

  /**
   * A chat born here that a page proved the server took, while the index does
   * not say so: a first send answered at once leaves no task id to write the
   * mark from. Main records it once per scope, so neither a restart nor a row
   * read again from the index brings the chat back as a draft. The mark is
   * not sent again if it is lost: the chat then stays a draft after a restart
   * until a head lists it with messages again.
   */
  const recordAcknowledgements = (scanned: Iterable<CatalogFeedState>) => {
    const identity = authorityScope
    if (!identity) return
    const learned: ChatServerAcknowledgement[] = []
    for (const feed of scanned) {
      for (const row of feed.rows) {
        if (row.origin !== 'local' || !row.serverAcknowledged) continue
        const key = catalogFeedRowKey(row)
        if (mask.acknowledged.has(key) || mask.localRows.get(key)?.serverAcknowledged) continue
        mask.acknowledged.add(key)
        learned.push({ agent: row.agent, chatId: row.chatId })
      }
    }
    if (learned.length === 0) return
    let raised = false
    for (const mark of learned) {
      for (const feed of feeds.values()) {
        const row = findRow(feed, mark.agent, mark.chatId)
        if (!row || row.serverAcknowledged) continue
        replaceRow(feed, { ...row, serverAcknowledged: true })
        raised = true
      }
    }
    for (let start = 0; start < learned.length; start += CATALOG_HIDE_BATCH_MAX) {
      const batch = learned.slice(start, start + CATALOG_HIDE_BATCH_MAX)
      // Sent after the caller's update of the feed: a dependency that throws at
      // once must not leave a published page half applied.
      Promise.resolve()
        .then(() => deps.markServerAcknowledged(identity, batch))
        .catch(() => {
          // Deliberately not retried: at most one mark per chat and scope. The
          // rows of this scope keep the acknowledgement either way.
        })
    }
    if (raised) deps.onChange()
  }

  /** The rows a page brought, with what this device knows of them. */
  const overlayPage = (rows: CatalogFeedRow[], items: readonly CatalogSessionItem[]) => {
    const inPage = new Set(items.map(item => `${item.agent}:${item.chatId}`))
    return rows
      .map(row => (inPage.has(catalogFeedRowKey(row)) ? overlayLocal(row) : row))
      .sort(compareCatalogFeedRows)
  }

  const addLocalRows = (feed: CatalogFeedState, agent: string) => {
    const now = deps.now()
    const published = hasPublishedHead(feed)
    const byKey = new Map(feed.rows.map(row => [catalogFeedRowKey(row), row]))
    for (const [key, local] of mask.localRows) {
      if (local.agent !== agent || isTombstoned(local.agent, local.chatId)) continue
      const existing = byKey.get(key)
      if (existing) byKey.set(key, overlayLocal(existing))
      // After a head only a local candidate joins; before it, the index is the
      // provisional view.
      else {
        // Judged with this scope's marks, or the index read that predates the
        // mark's write would bring the chat back as a draft.
        const known = withAcknowledgement(local)
        if (published && !isLocalOnlyCandidate(known, now)) continue
        byKey.set(key, overlayLocal(known))
      }
    }
    feed.rows = [...byKey.values()].sort(compareCatalogFeedRows)
  }

  const beginLocalRead = (): CatalogLocalReadToken => {
    const pending = new Set<string>()
    for (const [key, write] of mask.unreadWrites) if (write.pending > 0) pending.add(key)
    readIssue += 1
    return { mask, seq: unreadSeq, pending, issue: readIssue }
  }

  const applyLocalIndex = (
    agent: string,
    index: CatalogLocalIndex,
    token: CatalogLocalReadToken
  ) => {
    for (const chatId of index.deletedChatIds) mask.tombstones.add(`${agent}:${chatId}`)
    // The mask follows the access list like the local titles: an agent out of it
    // keeps no index sample that could come back when it returns.
    if (!deps.getAgentNames().includes(agent)) return
    // Main answers reads in any order: a read issued before one already applied
    // may hold an older sample of the disk.
    if (token.issue < (mask.appliedIssue.get(agent) ?? 0)) return
    mask.appliedIssue.set(agent, token.issue)
    for (const entry of index.entries) {
      const row = localRowFrom(agent, entry)
      const key = catalogFeedRowKey(row)
      const write = mask.unreadWrites.get(key)
      if (write && (write.seq > token.seq || token.pending.has(key))) {
        // Main does not queue index reads behind index writes: this sample may
        // predate the flag this device set since, so its flag is not news.
        const kept = mask.localRows.get(key)
        mask.localRows.set(key, {
          ...row,
          unreadTerminal: kept?.unreadTerminal ?? write.value,
          lastTerminalAt: kept?.lastTerminalAt ?? null,
        })
      } else {
        if (write) write.value = row.unreadTerminal
        mask.localRows.set(key, row)
      }
      mask.localEntries.set(key, entry)
    }
    for (const feed of feeds.values()) {
      if (feedIncludes(feed.key, agent)) addLocalRows(feed, agent)
    }
    recordAcknowledgements(feeds.values())
  }

  const readLocalIndex = (agent: string, forGeneration: number) => {
    const forScope = scope
    const token = beginLocalRead()
    deps.readLocalIndex(agent).then(
      index => {
        if (disposed || forGeneration !== generation || forScope !== scope) return
        if (token.mask !== mask) return
        applyLocalIndex(agent, index, token)
        deps.onChange()
      },
      // An unreadable index only loses the local paint of that agent; the
      // catalog still lists its sessions.
      () => undefined
    )
  }

  const readLocalIndexes = (forGeneration: number) => {
    localReadPending = false
    for (const agent of deps.getAgentNames()) readLocalIndex(agent, forGeneration)
  }

  const enterScope: CatalogFeeds['enterScope'] = next => {
    if (disposed) return
    generation = next.generation
    scope = next.scope
    authorityScope = next.authorityScope
    if (tombstoneTimer !== null) deps.clearTimer(tombstoneTimer)
    tombstoneTimer = null
    tombstoneAttempt = 0
    if (!next.sameUser) clearRetryWindow()
    deps.raiseSnapshotFloor()
    for (const key of feeds.keys()) feeds.set(key, newFeedState(key))
    mask = newMask(generation)
    localTitles = new Map()
    knownAgentNames = [...deps.getAgentNames()]
    readTombstones(generation)
    if (loadMenuData) readLocalIndexes(generation)
    else localReadPending = true
    for (const feed of feeds.values()) {
      if (isMounted(feed.key)) requestHead(feed.key, { forced: true })
    }
    deps.onChange()
  }

  const leaveScope: CatalogFeeds['leaveScope'] = () => {
    if (disposed) return
    generation = -1
    scope = ''
    authorityScope = null
    if (tombstoneTimer !== null) deps.clearTimer(tombstoneTimer)
    tombstoneTimer = null
    tombstoneAttempt = 0
    localReadPending = false
    clearRetryWindow()
    deps.raiseSnapshotFloor()
    for (const key of feeds.keys()) feeds.set(key, newFeedState(key))
    mask = newMask(generation)
    localTitles = new Map()
    knownAgentNames = []
    deps.onChange()
  }

  const setLoadMenuData: CatalogFeeds['setLoadMenuData'] = loaded => {
    if (disposed) return
    const rising = loaded && !loadMenuData
    loadMenuData = loaded
    if (!rising) return
    if (localReadPending && generation >= 0) readLocalIndexes(generation)
    for (const feed of feeds.values()) {
      if (isMounted(feed.key) && !hasPublishedHead(feed)) requestHead(feed.key, { forced: true })
    }
    for (const feed of feeds.values()) if (isMounted(feed.key)) drain(feed)
  }

  const createFeed = (key: CatalogFeedKey) => {
    const feed = newFeedState(key)
    feeds.set(key, feed)
    const agent = agentOfFeed(key)
    for (const name of agent === null ? deps.getAgentNames() : [agent]) addLocalRows(feed, name)
    return feed
  }

  const mountFeed: CatalogFeeds['mountFeed'] = key => {
    if (disposed) return () => undefined
    const feed = feeds.get(key) ?? createFeed(key)
    mountCounts.set(key, (mountCounts.get(key) ?? 0) + 1)
    drain(feed)
    let mounted = true
    return () => {
      if (!mounted) return
      mounted = false
      const remaining = (mountCounts.get(key) ?? 0) - 1
      if (remaining > 0) mountCounts.set(key, remaining)
      else mountCounts.delete(key)
    }
  }

  const releaseHosts: CatalogFeeds['releaseHosts'] = agents => {
    const keys = new Set<CatalogFeedKey>(['all'])
    for (const agent of agents) keys.add(`agent:${agent}`)
    for (const key of keys) requestHead(key, { forced: true })
  }

  const agentNamesChanged: CatalogFeeds['agentNamesChanged'] = () => {
    if (disposed) return
    const names = deps.getAgentNames()
    const current = new Set(names)
    const removed = knownAgentNames.filter(agent => !current.has(agent))
    const added = names.filter(agent => !knownAgentNames.includes(agent))
    knownAgentNames = [...names]
    if (!localReadPending && generation >= 0) {
      for (const agent of added) readLocalIndex(agent, generation)
    }
    if (removed.length > 0) {
      const gone = new Set(removed)
      for (const agent of removed) feeds.delete(`agent:${agent}`)
      for (const agent of removed) localTitles.delete(agent)
      // The index sample of a removed agent goes with its local titles (V3 = V13).
      for (const [key, row] of [...mask.localRows]) {
        if (!gone.has(row.agent)) continue
        mask.localEntries.delete(key)
        mask.localRows.delete(key)
      }
      // Nor can a read issued before it left: even if the read when it comes
      // back fails, an older answer still in flight is not taken.
      readIssue += 1
      for (const agent of removed) mask.appliedIssue.set(agent, readIssue)
      for (const feed of feeds.values()) feed.rows = feed.rows.filter(row => !gone.has(row.agent))
    }
    // A removed agent's feed is gone with its requests; one still mounted comes
    // back as a new feed, so nothing in flight for the old one can touch it.
    for (const key of mountCounts.keys()) if (!feeds.has(key)) createFeed(key)
    for (const feed of feeds.values()) {
      const agent = agentOfFeed(feed.key)
      if (agent !== null && !current.has(agent)) continue
      if (isMounted(feed.key)) requestHead(feed.key, { forced: true })
    }
    deps.onChange()
  }

  const onTailPage = (
    feed: CatalogFeedState,
    token: CatalogTailToken,
    page: IssuedCatalogSessionsPage
  ) => {
    if (!isCurrent(token) || !ownsChain(feed, token)) return
    if (page.nextCursor === token.cursor) {
      breakChain(feed)
      return
    }
    const { kept } = filterPage(page.items, token.epochs)
    const merged = mergeCatalogFeedPage(
      feed.rows,
      feed.chain,
      feed.brokenStreak,
      { items: kept, nextCursor: page.nextCursor },
      'tail',
      mergeOptions(feed, page.issueSeq, new Set())
    )
    feed.rows = overlayPage(merged.rows, kept)
    feed.chain = merged.chain
    feed.brokenStreak = 0
    recordAcknowledgements([feed])
    deps.onPublish({
      key: feed.key,
      kind: 'tail',
      items: kept,
      issueSeq: page.issueSeq,
      issuedAt: token.issuedAt,
      facade: null,
    })
  }

  const ownsChain = (feed: CatalogFeedState, token: CatalogTailToken) =>
    feeds.get(feed.key) === feed &&
    feed.chain.id === token.chainId &&
    feed.chain.status === 'open' &&
    feed.chain.cursor === token.cursor

  const breakChain = (feed: CatalogFeedState) => {
    feed.chain = { ...feed.chain, status: 'broken', cursor: null }
    feed.brokenStreak += 1
    requestHead(feed.key, { forced: true })
  }

  const onTailError = (feed: CatalogFeedState, token: CatalogTailToken, error: unknown) => {
    if (!isCurrent(token)) return
    if (isCatalogRateLimited(error)) {
      setRetryWindow(error)
      return
    }
    if (!ownsChain(feed, token)) return
    if (isTerminalCatalogCursorError(error)) breakChain(feed)
    else feed.chain = { ...feed.chain, tailError: true }
  }

  const loadMore: CatalogFeeds['loadMore'] = key => {
    if (disposed) return
    const feed = feeds.get(key)
    if (!feed || !canPaginate(feed) || feed.chain.cursor === null) return
    const token: CatalogTailToken = {
      generation,
      scope,
      chainId: feed.chain.id,
      cursor: feed.chain.cursor,
      issuedAt: deps.now(),
      epochs: captureEpochs(),
    }
    feed.tailInFlight = token
    const agent = agentOfFeed(key)
    const query = {
      ...(agent === null ? {} : { agent }),
      limit: CATALOG_PAGE_LIMIT,
      cursor: token.cursor,
    }
    deps.onChange()
    void deps
      .listCatalogSessions(query)
      .then(
        page => onTailPage(feed, token, page),
        error => onTailError(feed, token, error)
      )
      .finally(() => {
        if (disposed) return
        if (feed.tailInFlight === token) feed.tailInFlight = null
        deps.onChange()
      })
  }

  const retryTail: CatalogFeeds['retryTail'] = key => {
    if (disposed) return
    const feed = feeds.get(key)
    if (!feed) return
    feed.chain = { ...feed.chain, tailError: false }
    deps.onChange()
  }

  const catalogFeed: CatalogFeeds['catalogFeed'] = key => {
    const feed = feeds.get(key)
    const rows = visibleRows(key)
    const headState = feed?.headState ?? 'idle'
    // `failed` stays until a head publishes, so a retry of a feed that never
    // published reads its head in flight (or parked for the mask) instead:
    // without this the retry looked like an empty catalog.
    const headPending =
      feed !== undefined && (feed.headInFlight !== null || feed.pendingHead !== null)
    const failedHead = headState === 'failed' && !headPending
    return {
      rows,
      // An agent feed whose agent left the access list asks nothing: it is
      // not waiting for a head, whatever state it was recreated in.
      loading:
        isListed(key) &&
        (headState === 'loading' ||
          headState === 'idle' ||
          (headState === 'failed' && headPending)) &&
        rows.length === 0,
      headState,
      hasMore: feed?.chain.status === 'open',
      loadingMore: (feed?.tailInFlight ?? null) !== null,
      canPaginate: feed ? canPaginate(feed) : false,
      failureRow:
        feed?.chain.status === 'broken' && feed.headInFlight === null
          ? 'broken'
          : failedHead
            ? 'head'
            : feed?.chain.tailError
              ? 'tail'
              : null,
      retryAfterVersion,
      loadMore: () => loadMore(key),
      retryTail: () => retryTail(key),
      refresh: options => requestHead(key, { forced: options?.forced ?? false }),
    }
  }

  // ─── Live mutators ───
  //
  // They write every feed whose filter holds the row (`all` and the agent's own
  // feed), mounted or not, and never a tombstoned chat. A held host's rows take
  // only the unread flag (hidden until the release); the other mutators skip
  // them.

  const feedsOf = (agent: string) => {
    const own = feeds.get(`agent:${agent}`)
    const all = feeds.get('all')
    return [own, all].filter((feed): feed is CatalogFeedState => feed !== undefined)
  }

  const findRow = (feed: CatalogFeedState, agent: string, chatId: string) =>
    feed.rows.find(row => row.agent === agent && row.chatId === chatId)

  // Outside a scope (signed out) there is no list to write: a late mutator from
  // the previous session must not leave a row for the next one.
  const mayWrite = (agent: string, chatId: string) =>
    !disposed && generation >= 0 && !deps.isHostAccessBlocked(agent) && !isTombstoned(agent, chatId)

  const replaceRow = (feed: CatalogFeedState, next: CatalogFeedRow) => {
    const key = catalogFeedRowKey(next)
    feed.rows = [...feed.rows.filter(row => catalogFeedRowKey(row) !== key), next].sort(
      compareCatalogFeedRows
    )
  }

  /**
   * Local activity (a send, a reply, a new chat) on a row. Feeds that lack it
   * get a copy of it out of chain, so it stays listed as a local candidate
   * until the catalog reports it. Without any copy there is nothing to insert.
   */
  const stampActivity = (
    agent: string,
    chatId: string,
    at: number,
    update: (row: CatalogFeedRow, existed: boolean) => Partial<CatalogFeedRow>,
    seed: CatalogFeedRow | null = null
  ) => {
    if (!mayWrite(agent, chatId)) return
    const targets = feedsOf(agent)
    const source =
      targets.map(feed => findRow(feed, agent, chatId)).find(row => row !== undefined) ?? seed
    if (!source) return
    const seq = nextCatalogSequence()
    for (const feed of targets) {
      const existing = findRow(feed, agent, chatId)
      const base: CatalogFeedRow = existing ?? {
        ...source,
        chainId: null,
        serverActivityAt: null,
      }
      replaceRow(feed, {
        ...base,
        ...update(base, existing !== undefined),
        localActivityAt: maxOrNull(base.localActivityAt, at),
        localActivitySeq: seq,
        lastActivityAt: maxOrNull(base.lastActivityAt, at),
      })
    }
    deps.onChange()
  }

  const bumpActivity: CatalogFeeds['bumpActivity'] = (agent, chatId, at) =>
    stampActivity(agent, chatId, at, row => ({ messageCount: row.messageCount + 1 }))

  const appendNewEntry: CatalogFeeds['appendNewEntry'] = (agent, meta) => {
    const at = parseInstant(meta.updatedAt) ?? deps.now()
    const fresh: CatalogFeedRow = withUnreadWrite(
      withAcknowledgement({
        ...localRowFrom(agent, meta),
        origin: meta.origin ?? 'local',
      })
    )
    rereadIfUnknown(agent, meta.id)
    stampActivity(
      agent,
      meta.id,
      at,
      (row, existed) => (existed ? hydrationFields(row, meta) : {}),
      fresh
    )
  }

  /** A local entry over a row the feed already has. */
  const hydrationFields = (
    row: CatalogFeedRow,
    entry: { updatedAt: string; messageCount: number }
  ): Partial<CatalogFeedRow> => ({
    lastActivityAt: maxOrNull(row.lastActivityAt, parseInstant(entry.updatedAt)),
    messageCount: Math.max(row.messageCount, entry.messageCount),
  })

  const refreshLocalIndex: CatalogFeeds['refreshLocalIndex'] = agent => {
    if (disposed || generation < 0 || !deps.getAgentNames().includes(agent)) return
    readLocalIndex(agent, generation)
  }

  /** After `createChat`: an entry the mask has not seen reaches it by a re-read. */
  const rereadIfUnknown = (agent: string, chatId: string) => {
    if (!mask.localEntries.has(`${agent}:${chatId}`)) refreshLocalIndex(agent)
  }

  // The title is not a source here: the entry's title is on disk (the index).
  const upsertHydratedEntry: CatalogFeeds['upsertHydratedEntry'] = (agent, meta, _title) => {
    rereadIfUnknown(agent, meta.id)
    if (!mayWrite(agent, meta.id)) return
    for (const feed of feedsOf(agent)) {
      const existing = findRow(feed, agent, meta.id)
      if (existing) {
        replaceRow(feed, {
          ...existing,
          ...hydrationFields(existing, meta),
          provisional: false,
        })
      } else if (feed.key !== 'all') {
        // Opening is not activity: the row joins its agent's feed out of chain
        // and unstamped, and the next head keeps it only if it is listed.
        // Its index entry may predate a mark this scope sent to main.
        replaceRow(
          feed,
          withUnreadWrite(
            withAcknowledgement({ ...localRowFrom(agent, meta), localActivityAt: null })
          )
        )
      }
    }
    deps.onChange()
  }

  // A navigation's title echoes what a list showed (or names a chat nothing
  // lists yet): it is not written as the chat's title.
  const upsertProvisionalEntry: CatalogFeeds['upsertProvisionalEntry'] = (
    agent,
    chatId,
    _title
  ) => {
    if (!mayWrite(agent, chatId)) return
    const feed = feeds.get(`agent:${agent}`)
    if (!feed) return
    const existing = findRow(feed, agent, chatId)
    // The list the user opened it from may be another feed (Latest, the table):
    // its page observation, with its sequence, is what this row knows of the
    // server until its own feed's head; the newer observation wins (max-seq),
    // also over a row the agent feed already shows from the index.
    const allFeed = feeds.get('all')
    const listed = allFeed ? findRow(allFeed, agent, chatId) : undefined
    if (
      existing &&
      listed?.serverTitleSeq != null &&
      (existing.serverTitleSeq === null || existing.serverTitleSeq < listed.serverTitleSeq)
    ) {
      replaceRow(feed, {
        ...existing,
        serverTitle: listed.serverTitle,
        serverTitleSeq: listed.serverTitleSeq,
      })
    }
    if (!existing) {
      replaceRow(
        feed,
        withUnreadWrite({
          agent,
          chatId,
          serverTitle: listed?.serverTitle ?? null,
          serverTitleSeq: listed?.serverTitleSeq ?? null,
          lastActivityAt: null,
          chainId: null,
          serverActivityAt: null,
          localActivityAt: null,
          localActivitySeq: null,
          origin: null,
          serverAcknowledged: false,
          messageCount: 0,
          unreadTerminal: false,
          lastTerminalAt: null,
          provisional: true,
        })
      )
    }
    deps.onChange()
  }

  /**
   * The title of the user's rename, or of its rollback: never an insert. It is
   * the chat's local title in every feed, including one that lists it later.
   */
  const applyTitle: CatalogFeeds['applyTitle'] = (agent, chatId, title) => {
    if (!title || !mayWriteLocalTitle(agent, chatId)) return
    writeLocalTitle(agent, chatId, title)
    deps.onChange()
  }

  /**
   * Counts a disk write of the flag. When the last write of the chat settles
   * and any of the batch was rejected, the disk is read again: whatever it
   * holds is what the list shows.
   */
  const trackUnreadWrite = (agent: string, entry: CatalogUnreadWrite, write: Promise<unknown>) => {
    const owner = mask
    entry.pending += 1
    void write
      .then(
        () => undefined,
        () => {
          entry.rejected = true
        }
      )
      .then(() => {
        if (disposed || mask !== owner) return
        entry.pending -= 1
        if (entry.pending > 0 || !entry.rejected) return
        entry.rejected = false
        if (deps.getAgentNames().includes(agent)) readLocalIndex(agent, generation)
      })
  }

  const setUnread = (agent: string, chatId: string, unread: boolean, write: Promise<unknown>) => {
    // A held host still takes the flag: its rows are only hidden, and a head on
    // release would otherwise bring them back without it.
    if (disposed || generation < 0 || isTombstoned(agent, chatId)) {
      // Nothing here follows this write any more; its rejection is not news.
      write.catch(() => undefined)
      return
    }
    unreadSeq += 1
    const key = `${agent}:${chatId}`
    const entry = mask.unreadWrites.get(key) ?? {
      seq: unreadSeq,
      pending: 0,
      value: unread,
      rejected: false,
    }
    entry.seq = unreadSeq
    entry.value = unread
    mask.unreadWrites.set(key, entry)
    trackUnreadWrite(agent, entry, write)
    let changed = false
    for (const feed of feedsOf(agent)) {
      const existing = findRow(feed, agent, chatId)
      if (existing && existing.unreadTerminal !== unread) {
        replaceRow(feed, { ...existing, unreadTerminal: unread })
        changed = true
      }
    }
    if (changed) deps.onChange()
  }

  const removeRow: CatalogFeeds['removeRow'] = (agent, chatId) => {
    if (disposed) return
    mask.tombstones.add(`${agent}:${chatId}`)
    for (const feed of feedsOf(agent)) {
      feed.rows = feed.rows.filter(row => row.agent !== agent || row.chatId !== chatId)
    }
    localTitles.get(agent)?.delete(chatId)
    deps.onChange()
  }

  const hideAgent: CatalogFeeds['hideAgent'] = agent => {
    if (disposed) return
    for (const feed of feeds.values()) feed.rows = feed.rows.filter(row => row.agent !== agent)
    deps.onChange()
  }

  // ─── Facade ───

  /**
   * What a facade load returns for an agent: before any head, the local index
   * (minus tombstones) as the provisional view; after one, the feed's rows in
   * their order plus the local entries older than the loaded range, so an old
   * active chat is still found. Local entries inside the loaded range that the
   * catalog does not list (and are not local candidates) stay out.
   */
  const facadeMerged: CatalogFeeds['facadeMerged'] = (agent, index, token) => {
    // A read issued for an earlier mask (a sign-in since) only returns its view.
    if (token.mask === mask) applyLocalIndex(agent, index, token)
    const key: CatalogFeedKey = `agent:${agent}`
    const feed = feeds.get(key)
    const locals = index.entries
      .filter(entry => !isTombstoned(agent, entry.id))
      .map(entry =>
        resolveRow(
          `agent:${agent}`,
          withUnreadWrite(withAcknowledgement(localRowFrom(agent, entry))),
          entry.title
        )
      )
    if (!feed || !hasPublishedHead(feed)) {
      deps.onChange()
      return locals.sort(compareCatalogFeedRows)
    }
    const rows = visibleRows(key)
    const keys = new Set(rows.map(catalogFeedRowKey))
    const inChain = feed.rows.filter(row => row.chainId === feed.chain.id)
    const oldestLoaded =
      feed.chain.status === 'end'
        ? Number.NEGATIVE_INFINITY
        : inChain.reduce(
            (oldest, row) => Math.min(oldest, row.lastActivityAt ?? Number.POSITIVE_INFINITY),
            Number.POSITIVE_INFINITY
          )
    const beyond = locals.filter(
      row => !keys.has(catalogFeedRowKey(row)) && (row.lastActivityAt ?? 0) < oldestLoaded
    )
    deps.onChange()
    return [...rows, ...beyond].sort(compareCatalogFeedRows)
  }

  const serverActivityAt: CatalogFeeds['serverActivityAt'] = (agent, chatId) => {
    let best: number | null = null
    for (const feed of feedsOf(agent)) {
      const row = findRow(feed, agent, chatId)
      if (row && row.chainId === feed.chain.id) best = maxOrNull(best, row.serverActivityAt)
    }
    return best
  }

  const catalogTitle: CatalogFeeds['catalogTitle'] = (agent, chatId) => {
    for (const feed of feedsOf(agent).reverse()) {
      const row = findRow(feed, agent, chatId)
      // A session nothing titled shows the placeholder, which is not a title
      // to store: the first turn names it instead.
      if (row && row.chainId === feed.chain.id) {
        const resolved = resolveRow(feed.key, row)
        return resolved.titleSource === 'placeholder' ? null : resolved.title
      }
    }
    return null
  }

  const dispose = () => {
    // Requests in flight still settle; their settle must not write state, drain
    // or notify a consumer that is gone.
    disposed = true
    if (tombstoneTimer !== null) deps.clearTimer(tombstoneTimer)
    tombstoneTimer = null
    clearRetryWindow()
    generation = -1
  }

  return {
    enterScope,
    leaveScope,
    setLoadMenuData,
    mountFeed,
    requestHead,
    releaseHosts,
    agentNamesChanged,
    loadMore,
    retryTail,
    visibleRows,
    catalogFeed,
    bumpActivity,
    appendNewEntry,
    upsertHydratedEntry,
    refreshLocalIndex,
    hasLocalTitle: (agent, chatId) => localTitleOf(null, agent, chatId) !== null,
    upsertProvisionalEntry,
    applyTitle,
    markUnread: (agent, chatId, write) => setUnread(agent, chatId, true, write),
    clearUnread: (agent, chatId, write) => setUnread(agent, chatId, false, write),
    removeRow,
    hideAgent,
    beginLocalRead,
    facadeMerged,
    serverActivityAt,
    catalogTitle,
    feedState: key => feeds.get(key),
    mask: () => mask,
    retryAfterUntil: () => retryAfterUntil,
    dispose,
  }
}
