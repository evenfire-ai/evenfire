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
import type { CatalogFeedRow } from '@lib/catalogFeedMerge.types'
import type { CatalogSessionItem, ChatTombstoneListing } from '../../../../src/types'
import type { IssuedCatalogSessionsPage } from '../useChatStore'
import type {
  CatalogDeferredHead,
  CatalogFacadeIntent,
  CatalogFeedKey,
  CatalogFeedState,
  CatalogFeedView,
  CatalogFeedsDeps,
  CatalogHeadToken,
  CatalogLocalIndex,
  CatalogLocalMask,
  CatalogTailToken,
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
    failedAgents: new Set(),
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

function localRowFrom(agent: string, entry: CatalogLocalIndex['entries'][number]): CatalogFeedRow {
  const localActivityAt = parseInstant(entry.updatedAt)
  return {
    agent,
    chatId: entry.id,
    title: entry.title,
    lastActivityAt: localActivityAt,
    chainId: null,
    serverActivityAt: null,
    localActivityAt,
    localActivitySeq: null,
    origin: entry.origin ?? null,
    messageCount: entry.messageCount,
    unreadTerminal: entry.unreadTerminal ?? false,
    lastTerminalAt: entry.lastTerminalAt ?? null,
    provisional: false,
  }
}

/** The local index only adds what this device knows; server fields stay. */
function withLocalFields(row: CatalogFeedRow, local: CatalogFeedRow): CatalogFeedRow {
  return {
    ...row,
    localActivityAt: maxOrNull(row.localActivityAt, local.localActivityAt),
    lastActivityAt: maxOrNull(row.lastActivityAt, local.localActivityAt),
    unreadTerminal: row.unreadTerminal || local.unreadTerminal,
    lastTerminalAt: laterInstant(row.lastTerminalAt, local.lastTerminalAt),
    origin: row.origin ?? local.origin ?? null,
  }
}

export interface CatalogFeeds {
  enterScope: (scope: { generation: number; scope: string; sameUser: boolean }) => void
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
  visibleRows: (key: CatalogFeedKey) => CatalogFeedRow[]
  catalogFeed: (key: CatalogFeedKey) => CatalogFeedView
  /** Read-only view of the internal state, for the controller's projections. */
  feedState: (key: CatalogFeedKey) => Readonly<CatalogFeedState> | undefined
  mask: () => Readonly<CatalogLocalMask>
  retryAfterUntil: () => number | null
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
  let loadMenuData = false
  let mask = newMask(generation)
  let knownAgentNames: string[] = []
  let retryAfterUntil: number | null = null
  let retryAfterTimer: unknown = null
  let retryAfterVersion = 0
  let tombstoneTimer: unknown = null
  let tombstoneAttempt = 0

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

  const visibleRows = (key: CatalogFeedKey): CatalogFeedRow[] => {
    const feed = feeds.get(key)
    if (!feed) return []
    const names = new Set(deps.getAgentNames())
    return feed.rows.filter(
      row =>
        names.has(row.agent) &&
        !deps.isHostAccessBlocked(row.agent) &&
        !mask.failedAgents.has(row.agent) &&
        !isTombstoned(row.agent, row.chatId)
    )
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
      renameState: deps.renameState,
      placeholderFor: deps.placeholderFor,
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
    feed.rows = merged.rows
    feed.chain = merged.chain
    feed.tailInFlight = null
    feed.headState = 'loaded'
    feed.lastHeadPublishedAt = deps.now()
    feed.headFailures = 0
    feed.lastHeadIssueSeq = page.issueSeq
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

  const addLocalRows = (feed: CatalogFeedState, agent: string) => {
    const now = deps.now()
    const published = hasPublishedHead(feed)
    const byKey = new Map(feed.rows.map(row => [catalogFeedRowKey(row), row]))
    for (const [key, local] of mask.localRows) {
      if (local.agent !== agent || isTombstoned(local.agent, local.chatId)) continue
      const existing = byKey.get(key)
      if (existing) byKey.set(key, withLocalFields(existing, local))
      // After a head only a local candidate joins; before it, the index is the
      // provisional view.
      else if (!published || isLocalOnlyCandidate(local, now)) byKey.set(key, local)
    }
    feed.rows = [...byKey.values()].sort(compareCatalogFeedRows)
  }

  const readLocalIndexes = (forGeneration: number) => {
    const forScope = scope
    for (const agent of deps.getAgentNames()) {
      deps.readLocalIndex(agent).then(
        index => {
          if (forGeneration !== generation || forScope !== scope) return
          for (const chatId of index.deletedChatIds) mask.tombstones.add(`${agent}:${chatId}`)
          for (const entry of index.entries) {
            const row = localRowFrom(agent, entry)
            mask.localRows.set(catalogFeedRowKey(row), row)
          }
          for (const feed of feeds.values()) {
            if (feedIncludes(feed.key, agent)) addLocalRows(feed, agent)
          }
          deps.onChange()
        },
        // An unreadable index only loses the local paint of that agent; the
        // catalog still lists its sessions.
        () => undefined
      )
    }
  }

  const enterScope: CatalogFeeds['enterScope'] = next => {
    if (disposed) return
    generation = next.generation
    scope = next.scope
    if (tombstoneTimer !== null) deps.clearTimer(tombstoneTimer)
    tombstoneTimer = null
    tombstoneAttempt = 0
    if (!next.sameUser) clearRetryWindow()
    deps.raiseSnapshotFloor()
    for (const key of feeds.keys()) feeds.set(key, newFeedState(key))
    mask = newMask(generation)
    knownAgentNames = [...deps.getAgentNames()]
    readTombstones(generation)
    readLocalIndexes(generation)
    for (const feed of feeds.values()) {
      if (isMounted(feed.key)) requestHead(feed.key, { forced: true })
    }
    deps.onChange()
  }

  const setLoadMenuData: CatalogFeeds['setLoadMenuData'] = loaded => {
    if (disposed) return
    const rising = loaded && !loadMenuData
    loadMenuData = loaded
    if (!rising) return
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
    knownAgentNames = [...names]
    if (removed.length > 0) {
      const gone = new Set(removed)
      for (const agent of removed) feeds.delete(`agent:${agent}`)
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
    feed.rows = merged.rows
    feed.chain = merged.chain
    feed.brokenStreak = 0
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
    return {
      rows,
      loading: (headState === 'loading' || headState === 'idle') && rows.length === 0,
      headState,
      hasMore: feed?.chain.status === 'open',
      loadingMore: (feed?.tailInFlight ?? null) !== null,
      canPaginate: feed ? canPaginate(feed) : false,
      failureRow:
        feed?.chain.status === 'broken' && feed.headInFlight === null
          ? 'broken'
          : feed?.chain.tailError
            ? 'tail'
            : null,
      retryAfterVersion,
      loadMore: () => loadMore(key),
      retryTail: () => retryTail(key),
      refresh: options => requestHead(key, { forced: options?.forced ?? false }),
    }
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
    setLoadMenuData,
    mountFeed,
    requestHead,
    releaseHosts,
    agentNamesChanged,
    loadMore,
    retryTail,
    visibleRows,
    catalogFeed,
    feedState: key => feeds.get(key),
    mask: () => mask,
    retryAfterUntil: () => retryAfterUntil,
    dispose,
  }
}
