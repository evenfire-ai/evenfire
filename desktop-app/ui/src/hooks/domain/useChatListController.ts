import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChatDeleteOutcome } from '@contexts/AgentChatActionsContext'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import { isCatalogOutageError } from '@lib/catalogErrors'
import type { CatalogFeedRow } from '@lib/catalogFeedMerge.types'
import { byUpdatedDesc } from '@lib/catalogMerge'
import { agentChatPlaceholder } from '@lib/chatTitle'
import { type HostWakeStore, PROBE_TIMEOUT_MS } from '@lib/hostWakeStore'
import type { PendingRename } from '@lib/resolveSessionTitle'
import { sessionUnion } from '@lib/sessionUnion'
import type {
  ChatAuthorityScope,
  ChatDeleteFence,
  ChatIndex,
  ChatMetadata,
} from '../../../../src/types'
import {
  httpErrorStatus,
  isAuthorizationError,
  isConfirmedHostAccessRevoked,
  isHostAvailabilityError,
} from '../../lib/format'
import {
  currentCatalogSequence,
  listCatalogSessionsPage,
  nextCatalogSequence,
  type useChatStore,
} from '../useChatStore'
import type {
  CatalogFacadeIntent,
  CatalogFeedKey,
  CatalogFeedView,
  CatalogLocalEntry,
  CatalogLocalIndex,
  CatalogLocalReadToken,
  CatalogPublication,
} from './catalogFeeds.types'
import { type HiddenSessionsSync, createHiddenSessionsSync } from './hiddenSessionsSync'
import { type SessionFsmEvent, type SessionFsmStore, seedCatalogSnapshots } from './sessionFsm'
import { useMountedCatalogFeeds } from './useMountedCatalogFeeds'

// R1-M1: an 'offline' pending rename (a genuine network / 5xx failure) retries
// with each proof of life of its own Host and on every `window 'online'` event;
// another Host's answer does not spend its budget. A deterministic 5xx / 501
// would otherwise re-issue the PATCH forever, so cap the auto-retries per entry:
// 5 rides out a transient blip before giving up, while keeping the request
// volume bounded. Only failures that say something about the rename count
// toward this budget — a 404 ('in-flight', waiting for the session to
// materialize) is a wait, retried only when a catalog page lists the session,
// and a sleeping Host's answer is not the rename's fault. On exhaustion the
// optimistic local title is KEPT (no rollback, no more PATCH); an explicit
// fresh user rename replaces the entry and starts a new budget.
export const MAX_RENAME_SYNC_ATTEMPTS = 5
// A 502/503 that no proof of life of the Host followed may be a sleeping Host,
// so it does not spend the budget above. A retry fired BY a proof of life is
// different: the Host was awake when the PATCH left, yet it never shows a newer
// proof of life during the PATCH, so a deterministic 503 from an awake Host
// would be retried on every answer forever. Only those retries count toward
// this cap; reconnects and catalog pages say nothing about the Host, so a
// sleeping Host never reaches it. Higher than the normal budget so a Host that
// is still waking up when it first answers keeps its rename.
export const MAX_RENAME_UNAVAILABLE_ATTEMPTS = 20

const CATALOG_OFFLINE_TOAST = 'Chat list is offline. Showing saved chats.'

/**
 * useChatListController (spec-v2 §4.4) — owns the whole sidebar chat-list
 * subsystem extracted from the god-hook:
 *
 *  - the per-agent `chatList` for the SELECTED agent and the cross-agent
 *    "Latest sessions" list, both projections of the session catalog feeds
 *    (`catalogFeeds`: `agent:<selected>` and `all`), plus the facade
 *    `loadChatList` the agent-selection effect calls;
 *  - the pending per-agent chat selection ref consumed by the parent's
 *    agent-selection effect;
 *  - chat CRUD (create / rename / delete) and the narrow mutation API the
 *    parent's remaining flows (reconciler branches, unread effects, switchToChat,
 *    sendAgentMessage, the agent-selection effect) call to keep the feeds in
 *    sync.
 *
 * The controller is the SINGLE owner of the lists' state and exposes semantic
 * imperative operations. The few parent-side concerns the CRUD needs
 * (switchToChat, scrollChatToBottom, dispatchSession, discardComposerDraft, the
 * live active chat) are injected through a stable `host` ref the parent fills
 * each render.
 */

export interface SidebarChatEntry extends ChatMetadata {
  remote?: boolean
}

/** Cross-agent sidebar entry (dev's `latestChatSessions`): a chat plus its owning agent. */
export interface LatestSidebarChatEntry extends SidebarChatEntry {
  agentRef: string
}

/**
 * The feed the All sessions table shows, as the table reads it: its visible
 * rows and what the table needs to page through it (C10's auto-pagination).
 */
export interface SessionsTableFeed {
  key: CatalogFeedKey
  rows: LatestSidebarChatEntry[]
  loading: boolean
  canPaginate: boolean
  loadingMore: boolean
  failureRow: CatalogFeedView['failureRow']
  /** The chain still has pages, also while a rate-limit window keeps it from paging. */
  hasMore: boolean
  loadMore: () => void
  retryTail: () => void
  refresh: (options?: { forced?: boolean }) => void
}

/** The pending selection requested for an agent before its chats have loaded. */
export type PendingChatSelection =
  | { mode: 'latest'; chatId: null }
  | { mode: 'none'; chatId: null }
  | { mode: 'specific'; chatId: string; title?: string }

/**
 * Parent-owned collaborators the CRUD flows need. The parent fills this ref each
 * render (after switchToChat & friends are defined) so the controller's stable
 * callbacks always reach the latest closures without recreating themselves.
 */
export interface ChatListControllerHost {
  switchToChat: (
    agentRef: string,
    chatId: string,
    options?: { onCurrentError?: (error: unknown) => void }
  ) => Promise<void>
  beginSelectionIntent: () => number
  getSelectionIntentRevision: () => number
  clearPendingSelection: (agentRef: string, preserveSpecificChatId?: string) => void
  clearActiveChat: () => void
  scrollChatToBottom: () => void
  dispatchSession: (chatKey: string, event: SessionFsmEvent) => void
  discardComposerDraft: (agentRef: string, chatId: string) => void
  getActiveChatId: () => string | null
  /**
   * `${agentRef}:${chatId}` of the active chat, agent and chat read from one
   * place, so a head never drops the chat the user is writing in from its own
   * agent's feed.
   */
  getActiveChatKey: () => string | null
  /** True while a chat switch is unconfirmed: its history is loading, or a remembered transcript is shown before its last-active write settles. */
  getChatSwitchInFlight: () => boolean
  getAutoSelectedChatId: () => string | null
  markAutoSelectedChat: (chatId: string | null) => void
  shouldAutoSelectLatest: () => boolean
  /**
   * Transient feedback for a rename that genuinely failed (spec 15 §2.5). The
   * parent owns the toast stack; the controller reaches it through this ref
   * rather than taking `pushToast` as a param (its callers don't have it).
   */
  pushToast: (message: string, tone: 'success' | 'error' | 'info') => void
}

interface UseChatListControllerParams {
  selectedAgent: string | null
  agentNames: string[]
  isAuthenticated: boolean
  scopeKey: string
  /**
   * The USER portion of the scope (`currentUserId ?? 'unknown-user'`), passed
   * explicitly rather than split from `scopeKey` (which is `${userId}:${teamId}`).
   * The pending-rename queue is per-user (sessions are keyed by userId server-side),
   * so it must be dropped when the user identity changes but PRESERVED across a
   * team-switch of the same user — see the teardown effect below.
   */
  authUserKey: string
  authorityScope: ChatAuthorityScope
  loadMenuData: boolean
  chatStore: ReturnType<typeof useChatStore>
  fsm: SessionFsmStore
  host: MutableRefObject<ChatListControllerHost | null>
  isHostAccessBlocked: (agentRef: string) => boolean
  getHostAuthorityEpoch: (agentRef: string) => number
  /** Changes whenever `isHostAccessBlocked` may answer differently. */
  hostAuthorityRevision: number
  onHostAccessRevoked: (agentRef: string) => void
  onHostAuthorityUncertain: (agentRef: string) => void
  /**
   * Each proof of life of a host retries that host's `offline` renames, and
   * tells a failed PATCH whether the host was answering when it failed.
   */
  hostWakeStore?: Pick<HostWakeStore, 'subscribeHostAlive' | 'lastAliveAt'>
}

/**
 * Classify a failed rename RPC for the pending-rename queue (spec 15 §2.5). The
 * HTTP status rides the error message as `(NNN)` (see rpcProxyClient.renameSession
 * — the raw title is never in the message). A missing status (a bare transport
 * error) is treated as a network failure.
 *  - 'not-found' (404): session not materialized server-side yet → keep pending,
 *    retry once a catalog page lists it. NOT an error; no rollback.
 *  - 'client-error' (other 4xx, such as 400 invalid title): a genuine rejection
 *    → roll the optimistic title back and toast. Authorization failures are
 *    handled separately because a generic 401/403 does not prove revocation.
 *  - 'unavailable' (502, 503, `host_waking:`): the host may be asleep → queue
 *    offline; it only spends budget when the host had answered since the PATCH.
 *  - 'network' (other 5xx / no status): transient → queue offline.
 */
function classifyRenameError(
  error: unknown
): 'not-found' | 'client-error' | 'unavailable' | 'network' {
  const message = error instanceof Error ? error.message : String(error)
  const match = message.match(/\((\d{3})\)/)
  const status = match ? Number(match[1]) : (httpErrorStatus(error) ?? null)
  if (status === 404) return 'not-found'
  if (status === 401 || status === 403) return 'network'
  if (status !== null && status >= 400 && status < 500) return 'client-error'
  if (status === 502 || status === 503 || isHostAvailabilityError(error)) return 'unavailable'
  return 'network'
}

/** What a flush of the pending renames retries; see `flushPendingRenames`. */
interface RenameFlush {
  inFlightKeys?: Set<string>
  agentRef?: string
  // The flush was fired by a proof of life of `agentRef` (E16).
  afterProofOfLife?: boolean
}

/** One user rename waiting for the server (spec 15 §2.5). */
type PendingRenameEntry = {
  agentRef: string
  chatId: string
  title: string
  // Title BEFORE the first rename of the current pending chain (the last
  // non-pending value) — the rollback target. Preserved across a re-rename
  // so a rollback never restores an unconfirmed optimistic title (FIX 2).
  previousTitle: string
  state: PendingRename
  // A PATCH for this exact entry is in flight right now (FIX 1), or the local
  // write that precedes the first PATCH has not finished. Distinct from `state`
  // (the durable 'in-flight'/'offline' pending kind): this gates re-entrancy so
  // a flush never fires a duplicate or early PATCH.
  sending: boolean
  // R1-M1: count of GENUINE ('offline' network / 5xx) failed sync attempts
  // for THIS entry (never reset while the entry lives). A 404 ('in-flight')
  // does NOT increment it — that is a wait for materialization, not a
  // failure. Drives the retry budget above.
  failureCount: number
  // 502/503 failures of retries fired by a proof of life that did not spend
  // `failureCount` (no newer proof of life after the PATCH left); capped by
  // MAX_RENAME_UNAVAILABLE_ATTEMPTS.
  unavailableCount: number
  // R1-M1: budget exhausted — keep the optimistic local title but stop
  // auto-retrying on host answers/online. Only 'offline' entries can reach this;
  // a fresh user rename makes a new entry.
  retriesExhausted: boolean
  // The entry has left the queue for good (confirmed, rejected or revoked),
  // whether or not it was still the current entry for its key.
  settled: boolean
}
function sameAuthorityScope(left: ChatAuthorityScope, right: ChatAuthorityScope): boolean {
  return (
    left.environmentKey === right.environmentKey &&
    left.userId === right.userId &&
    left.teamId === right.teamId
  )
}

/**
 * The identity a local deletion is bound to, identical to main's
 * `sameChatDeletionIdentity`: environment + user. The team is not part of it,
 * so a confirmed deletion keeps holding after a team switch.
 */
function sameChatDeletionIdentity(left: ChatAuthorityScope, right: ChatAuthorityScope): boolean {
  return left.environmentKey === right.environmentKey && left.userId === right.userId
}

export function deletedChatIdsForScope(index: ChatIndex, scope: ChatAuthorityScope): string[] {
  return [
    ...new Set(
      (index.deletedChatTombstones ?? [])
        .filter(tombstone => sameChatDeletionIdentity(tombstone.authorityScope, scope))
        .map(tombstone => tombstone.chatId)
    ),
  ]
}

function toLocalIndex(index: ChatIndex, scope: ChatAuthorityScope): CatalogLocalIndex {
  return { entries: index.chats, deletedChatIds: deletedChatIdsForScope(index, scope) }
}

/**
 * A feed row as the list consumers read it. A row with no known activity (a
 * provisional row, or a session whose last turn is unknown) has no `updatedAt`
 * rather than a fabricated one, so it never reads as decades old.
 */
function sidebarEntryFromRow(
  row: CatalogFeedRow,
  remote = false,
  local?: CatalogLocalEntry
): SidebarChatEntry {
  const updatedAt =
    row.lastActivityAt === null || row.lastActivityAt <= 0
      ? ''
      : new Date(row.lastActivityAt).toISOString()
  return {
    id: row.chatId,
    title: row.title,
    createdAt: local?.createdAt ?? updatedAt,
    updatedAt,
    messageCount: row.messageCount,
    // The activity panel totals these; without them it re-reads transcripts.
    ...(local?.errorCount !== undefined ? { errorCount: local.errorCount } : {}),
    ...(local?.toolCallCount !== undefined ? { toolCallCount: local.toolCallCount } : {}),
    ...(row.unreadTerminal ? { unreadTerminal: true } : {}),
    ...(row.lastTerminalAt ? { lastTerminalAt: row.lastTerminalAt } : {}),
    ...(row.origin ? { origin: row.origin } : {}),
    ...(remote ? { remote: true } : {}),
  }
}

function agentFeedKey(agentRef: string): CatalogFeedKey {
  return `agent:${agentRef}`
}

export function useChatListController({
  selectedAgent,
  agentNames,
  isAuthenticated,
  scopeKey,
  authUserKey,
  authorityScope,
  loadMenuData,
  chatStore,
  fsm,
  host,
  isHostAccessBlocked,
  getHostAuthorityEpoch,
  hostAuthorityRevision,
  onHostAccessRevoked,
  onHostAuthorityUncertain,
  hostWakeStore,
}: UseChatListControllerParams) {
  // Selection requested for an agent before its chats have loaded, consumed by
  // the parent's agent-selection effect. Ref (not state): imperative, per-agent.
  const pendingChatSelectionByAgentRef = useRef<Record<string, PendingChatSelection>>({})
  // A `none` request that a run of the selection effect already served: its
  // revision, and the pending object it served. Only its own facade may consume
  // it, so it cannot leak into a later request of the agent.
  const suppressionRevByAgentRef = useRef(
    new Map<string, { rev: number; served: PendingChatSelection }>()
  )
  const deletedChatIdsByAgentRef = useRef(new Map<string, Set<string>>())
  const requestGenerationRef = useRef(0)
  const authorityScopeGenerationRef = useRef(0)
  const agentNamesRef = useRef(agentNames)
  agentNamesRef.current = agentNames
  const agentNamesKey = agentNames.join('\n')
  const currentAuthorityScopeRef = useRef(`${isAuthenticated}:${scopeKey}`)
  currentAuthorityScopeRef.current = `${isAuthenticated}:${scopeKey}`
  const authorityScopeRef = useRef(authorityScope)
  authorityScopeRef.current = authorityScope
  const isHostAccessBlockedRef = useRef(isHostAccessBlocked)
  isHostAccessBlockedRef.current = isHostAccessBlocked
  const getHostAuthorityEpochRef = useRef(getHostAuthorityEpoch)
  getHostAuthorityEpochRef.current = getHostAuthorityEpoch
  const getIndexRef = useRef(chatStore.getIndex)
  getIndexRef.current = chatStore.getIndex
  const fsmRef = useRef(fsm)
  fsmRef.current = fsm
  const catalogToastShownRef = useRef(false)
  const catalogToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Each agent's last `loadChatList`: its intent (identity of the newest facade),
  // the view it returned, and where it stands with its caller. A facade that
  // settles against the published view (cooldown) waits for its caller to have
  // made its own selection, so the auto-select judges that selection.
  const facadeViewByAgentRef = useRef(
    new Map<
      string,
      {
        intent: CatalogFacadeIntent
        merged: SidebarChatEntry[]
        requestGeneration: number
        callerDone: boolean
        settledByView: boolean
      }
    >()
  )
  const [feedsVersion, setFeedsVersion] = useState(0)

  // Spec 15 §2.5 (B21) — pending-rename queue. A user rename is optimistic-local
  // first, then synced by RPC; while unconfirmed the local title wins over the
  // server (§2.2 cases E/F). Kept in a ref (NOT on the persisted ChatMetadata):
  // it must live in memory only and survive list rebuilds + retries. Keyed by
  // `${agentRef}:${chatId}`. `state` maps directly to `resolveSessionTitle`'s
  // `pendingRename`: 'in-flight' (PATCH sent / awaiting the session to exist
  // server-side after a 404) or 'offline' (network failure, retried when the
  // host answers or connectivity returns).
  const pendingRenamesRef = useRef<Map<string, PendingRenameEntry>>(new Map())
  // When each chat's latest rename left the queue, on the catalog clock
  // (`nextCatalogSequence`). A catalog page requested before that moment may
  // still carry the title the rename replaced (#1091 A21).
  const renameSettledSeqRef = useRef(new Map<string, number>())
  // The title each chat's last catalog page reported, with that page's
  // sequence: the rollback target of a rename that fails.
  const serverTitleByKeyRef = useRef(new Map<string, { title: string; issueSeq: number }>())

  const pendingRenameKey = (agentRef: string, chatId: string): string => `${agentRef}:${chatId}`
  const authUserKeyRef = useRef(authUserKey)

  useEffect(() => {
    authUserKeyRef.current = authUserKey
  }, [authUserKey])

  /**
   * Takes `entry` out of the queue. Only the key's current entry deletes the key
   * and stamps the settle time; a superseded entry is only marked settled, and
   * the current entry's own settle stamps the key later. Returns whether `entry`
   * was current.
   */
  const settlePendingRename = useCallback((key: string, entry: PendingRenameEntry): boolean => {
    entry.settled = true
    if (pendingRenamesRef.current.get(key) !== entry) return false
    pendingRenamesRef.current.delete(key)
    renameSettledSeqRef.current.set(key, nextCatalogSequence())
    return true
  }, [])

  /**
   * The rename state a catalog page must respect for one chat (§2.2 E/F): a
   * pending rename's own state; 'in-flight' when the page was requested before
   * the chat's last rename settled (its title may predate the rename, so the
   * local title keeps winning); otherwise 'none'.
   */
  const catalogTitleRenameState = useCallback(
    (agentRef: string, chatId: string, issueSeq: number): PendingRename => {
      const key = pendingRenameKey(agentRef, chatId)
      const pending = pendingRenamesRef.current.get(key)
      if (pending) return pending.state
      const settledSeq = renameSettledSeqRef.current.get(key)
      if (settledSeq !== undefined && issueSeq <= settledSeq) return 'in-flight'
      return 'none'
    },
    []
  )

  // Indirection so the feeds (created before the queue) can retry pending
  // renames after a page without depending on the queue's identity.
  const flushPendingRenamesRef = useRef<(options: RenameFlush) => void>(() => {})
  // Same indirection for the facade's auto-select, which needs the host ref
  // and the selection refs declared below.
  const settleFacadeRef = useRef<(key: CatalogFeedKey, facade: CatalogFacadeIntent) => void>(
    () => {}
  )

  const queueCatalogOfflineToast = () => {
    if (catalogToastShownRef.current || catalogToastTimerRef.current !== null) return
    const authorityScopeGeneration = authorityScopeGenerationRef.current
    catalogToastTimerRef.current = setTimeout(() => {
      catalogToastTimerRef.current = null
      if (authorityScopeGenerationRef.current !== authorityScopeGeneration) return
      const currentHost = host.current
      if (!currentHost) return
      catalogToastShownRef.current = true
      currentHost.pushToast(CATALOG_OFFLINE_TOAST, 'info')
    }, 0)
  }
  const queueCatalogOfflineToastRef = useRef(queueCatalogOfflineToast)
  queueCatalogOfflineToastRef.current = queueCatalogOfflineToast

  const feeds = useMountedCatalogFeeds({
    listCatalogSessions: listCatalogSessionsPage,
    listTombstones: () => window.clerum.chat.listTombstones(),
    markServerAcknowledged: (scope, marks) =>
      window.clerum.chat.markServerAcknowledged(scope, marks),
    readLocalIndex: agentRef =>
      getIndexRef.current(agentRef).then(index => toLocalIndex(index, authorityScopeRef.current)),
    getAgentNames: () => agentNamesRef.current,
    isHostAccessBlocked: agentRef => isHostAccessBlockedRef.current(agentRef),
    getHostAuthorityEpoch: agentRef => getHostAuthorityEpochRef.current(agentRef),
    isDeletedLocally: (agentRef, chatId) =>
      deletedChatIdsByAgentRef.current.get(agentRef)?.has(chatId) ?? false,
    getActiveChatKey: () => host.current?.getActiveChatKey() ?? null,
    renameState: catalogTitleRenameState,
    renameTitle: (agentRef, chatId) =>
      pendingRenamesRef.current.get(pendingRenameKey(agentRef, chatId))?.title ?? null,
    placeholderFor: agentChatPlaceholder,
    raiseSnapshotFloor: () => fsmRef.current.raiseCatalogSequenceFloor(currentCatalogSequence()),
    onPublish: (publication: CatalogPublication) => {
      // Only rows the feed published: a lagging page that still lists a deleted
      // chat must not recreate its state machine entry.
      seedCatalogSnapshots(fsmRef.current, publication.items, publication)
      for (const item of publication.items) {
        const itemKey = `${item.agent}:${item.chatId}`
        // Feeds publish in any order; a page requested earlier does not
        // replace what a later one reported.
        const known = serverTitleByKeyRef.current.get(itemKey)
        if (known && known.issueSeq > publication.issueSeq) continue
        if (item.title) {
          serverTitleByKeyRef.current.set(itemKey, {
            title: item.title,
            issueSeq: publication.issueSeq,
          })
        } else {
          serverTitleByKeyRef.current.delete(itemKey)
        }
      }
      if (publication.kind === 'head') catalogToastShownRef.current = false
      // A session the catalog lists exists on its host: a rename that got a 404
      // waiting for it can go now. Renames that failed while the host slept
      // wait for the host itself to answer.
      flushPendingRenamesRef.current({
        inFlightKeys: new Set(publication.items.map(item => `${item.agent}:${item.chatId}`)),
      })
      if (publication.kind === 'head' && publication.facade !== null) {
        settleFacadeRef.current(publication.key, publication.facade)
      }
    },
    onFacadeSettled: (key, facade) => {
      // Inside the cooldown this can run within `loadChatList`, before its
      // caller has selected anything: the current facade waits for its caller.
      const facadeView =
        key === 'all' ? undefined : facadeViewByAgentRef.current.get(key.slice('agent:'.length))
      if (facadeView?.intent === facade && !facadeView.callerDone) {
        facadeView.settledByView = true
        return
      }
      settleFacadeRef.current(key, facade)
    },
    onHeadFailure: (_key, error) => {
      // The catalog gives no per-host signal: a denied session token reads the
      // same as an outage, and only a 401 belongs to the session path.
      if (isCatalogOutageError(error) || httpErrorStatus(error) === 403) {
        queueCatalogOfflineToastRef.current()
      }
    },
    onChange: () => setFeedsVersion(version => version + 1),
    now: () => Date.now(),
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  })

  // Live `selectedAgent` for the stable callbacks below. A ref keeps the
  // callbacks stable while always reading the committed value at call time.
  const selectedAgentRef = useRef(selectedAgent)
  useEffect(() => {
    selectedAgentRef.current = selectedAgent
    return () => {
      if (selectedAgentRef.current === selectedAgent) {
        selectedAgentRef.current = null
      }
    }
  }, [selectedAgent])

  // Leaving an agent ends the `none` request it served, even when the run that
  // served it was cancelled before consuming its pending selection: going back
  // to the agent with the same revision is a new visit. A `none` written after
  // the served one is another request, not yet served, and stays. Runs in the
  // effect body, not in its cleanup, so StrictMode's replay does not fire it.
  const lastCommittedAgentRef = useRef<string | null>(null)
  useEffect(() => {
    const previousAgent = lastCommittedAgentRef.current
    lastCommittedAgentRef.current = selectedAgent
    if (previousAgent === null || previousAgent === selectedAgent) return
    const served = suppressionRevByAgentRef.current.get(previousAgent)?.served
    if (served !== undefined && pendingChatSelectionByAgentRef.current[previousAgent] === served) {
      delete pendingChatSelectionByAgentRef.current[previousAgent]
    }
    suppressionRevByAgentRef.current.delete(previousAgent)
  }, [selectedAgent])

  // The engine must know whether menu data is loaded before it enters a scope,
  // and the feeds must be mounted before the entry fires their heads.
  useEffect(() => {
    feeds.setLoadMenuData(loadMenuData)
  }, [feeds, loadMenuData])

  useEffect(() => feeds.mountFeed('all'), [feeds])

  useEffect(() => {
    if (!selectedAgent) return
    return feeds.mountFeed(agentFeedKey(selectedAgent))
  }, [feeds, selectedAgent])

  // The feed the All sessions table shows while it is open: `all`, or the
  // filtered agent's own feed (a server-side filter, so a long tail of other
  // agents' rows never has to be paged through to fill the table).
  const [sessionsTableFeedKey, setSessionsTableFeedKey] = useState<CatalogFeedKey | null>(null)
  const sessionsTableFeedKeyRef = useRef(sessionsTableFeedKey)
  sessionsTableFeedKeyRef.current = sessionsTableFeedKey
  useEffect(() => {
    if (sessionsTableFeedKey === null) return
    const unmount = feeds.mountFeed(sessionsTableFeedKey)
    feeds.requestHead(sessionsTableFeedKey)
    // A feed created by this mount carries the local rows it was seeded with,
    // which no engine change has announced yet.
    setFeedsVersion(version => version + 1)
    return unmount
  }, [feeds, sessionsTableFeedKey])
  const mountSessionsTableFeed = useCallback((agentFilter: string | null) => {
    const key: CatalogFeedKey = agentFilter === null ? 'all' : agentFeedKey(agentFilter)
    setSessionsTableFeedKey(key)
    return () => setSessionsTableFeedKey(current => (current === key ? null : current))
  }, [])

  // Pushes local deletions to the session catalog (hide). Created per mount and
  // declared before the scope effect, so a scope entry always finds it.
  const hideSyncRef = useRef<HiddenSessionsSync | null>(null)
  const listUnackedTombstonesRef = useRef(chatStore.listUnackedTombstones)
  listUnackedTombstonesRef.current = chatStore.listUnackedTombstones
  const ackTombstonesRef = useRef(chatStore.ackTombstones)
  ackTombstonesRef.current = chatStore.ackTombstones
  const hideCatalogSessionsRef = useRef(chatStore.hideCatalogSessions)
  hideCatalogSessionsRef.current = chatStore.hideCatalogSessions
  useEffect(() => {
    const sync = createHiddenSessionsSync({
      listUnacked: scope => listUnackedTombstonesRef.current(scope),
      hide: (scope, items) => hideCatalogSessionsRef.current(scope, items),
      ack: (scope, acks) => ackTombstonesRef.current(scope, acks),
      warn: (message, detail) => console.warn(message, detail),
      now: () => Date.now(),
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    })
    hideSyncRef.current = sync
    return () => {
      sync.dispose()
      if (hideSyncRef.current === sync) hideSyncRef.current = null
    }
  }, [])

  useEffect(() => {
    const handleOnline = () => hideSyncRef.current?.trigger()
    window.addEventListener('online', handleOnline)
    return () => window.removeEventListener('online', handleOnline)
  }, [])

  const lastUserKeyRef = useRef<string | null>(null)
  const agentNamesKeyAtEntryRef = useRef(agentNamesKey)
  useEffect(() => {
    requestGenerationRef.current += 1
    authorityScopeGenerationRef.current += 1
    deletedChatIdsByAgentRef.current.clear()
    facadeViewByAgentRef.current.clear()
    serverTitleByKeyRef.current.clear()
    catalogToastShownRef.current = false
    agentNamesKeyAtEntryRef.current = agentNamesKey
    if (!isAuthenticated) {
      lastUserKeyRef.current = null
      feeds.leaveScope()
      hideSyncRef.current?.leaveScope()
    } else {
      // The rate-limit window is the user's: a team switch keeps it.
      const sameUser = lastUserKeyRef.current === authUserKeyRef.current
      lastUserKeyRef.current = authUserKeyRef.current
      feeds.enterScope({
        generation: authorityScopeGenerationRef.current,
        scope: currentAuthorityScopeRef.current,
        sameUser,
        authorityScope: authorityScopeRef.current,
      })
      hideSyncRef.current?.enterScope({
        generation: authorityScopeGenerationRef.current,
        scope: authorityScopeRef.current,
        sameUser,
      })
    }
    // A toast queued for this scope must never flush into the next scope or
    // after unmount: the cleanup runs on both.
    return () => {
      if (catalogToastTimerRef.current !== null) {
        clearTimeout(catalogToastTimerRef.current)
        catalogToastTimerRef.current = null
      }
    }
    // The access list is read through its ref when the scope is entered; its
    // own changes go through the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feeds, isAuthenticated, scopeKey])

  // A change of the access list drops removed agents' rows and reloads the
  // mounted feeds. The scope entry already read the list it started with.
  useEffect(() => {
    if (agentNamesKeyAtEntryRef.current === agentNamesKey) return
    agentNamesKeyAtEntryRef.current = agentNamesKey
    feeds.agentNamesChanged()
  }, [feeds, agentNamesKey])

  // R1-H1 — the pending-rename queue is per-USER identity. mcp-host keys a chat
  // session by userId (`${userSub}:rpc:${agent}:${chatId}`) and filters by
  // `conversation.user_id === userId`, so a queued rename stays legitimate across
  // a TEAM-switch of the same user and must keep syncing. Only a change of user
  // identity (logout, or login as someone else) makes the queued renames belong to
  // a foreign identity — drop them so a later flush never PATCHes them under the
  // new user's token. Keyed on the user portion ONLY, never the combined
  // `scopeKey`: clearing on a team-switch would strip the pending marker and let
  // the server title overwrite the user's own optimistic rename on the next page
  // (resolveSessionTitle case C). This hook is never unmounted on logout/team-switch
  // (it lives at App's root), so this effect is the queue's only identity teardown.
  // A PATCH still in flight when this runs no-ops on completion without re-inserting
  // (attemptRenameRpc's `pendingRenamesRef.current.get(key) !== entry` guard).
  useEffect(() => {
    pendingRenamesRef.current.clear()
    renameSettledSeqRef.current.clear()
  }, [authUserKey])

  // A hold is enforced at read time (the projections filter held Hosts, and
  // every page compares its Host's epoch), so holding a Host needs no reload.
  // Its reads were discarded while it was held, so a released Host's rows come
  // back through a forced head of `all` and of its own feed.
  const heldAgentsRef = useRef(new Set<string>())
  useEffect(() => {
    const held = new Set(agentNamesRef.current.filter(agentRef => isHostAccessBlocked(agentRef)))
    const released = [...heldAgentsRef.current].filter(
      agentRef => !held.has(agentRef) && agentNamesRef.current.includes(agentRef)
    )
    heldAgentsRef.current = held
    if (released.length > 0) feeds.releaseHosts(released)
  }, [feeds, agentNamesKey, hostAuthorityRevision, isHostAccessBlocked])

  // Window focus refreshes the mounted feeds, within their cooldown.
  useEffect(() => {
    const handleFocus = () => {
      feeds.requestHead('all')
      const agentRef = selectedAgentRef.current
      if (agentRef) feeds.requestHead(agentFeedKey(agentRef))
      const tableKey = sessionsTableFeedKeyRef.current
      if (tableKey) feeds.requestHead(tableKey)
    }
    window.addEventListener('focus', handleFocus)
    return () => window.removeEventListener('focus', handleFocus)
  }, [feeds])

  // ─── Facade (agent-selection effect) ───

  /**
   * The agent's chats for the selection effect: `{index, merged}`, where
   * `merged` is the facade view (the local index before the agent's first head,
   * the feed afterwards), plus a head of the agent's feed within its cooldown.
   * That head carries this call's selection revision: when it publishes (or the
   * view it stands for settles) the newest catalog session may be auto-selected.
   */
  const loadChatList = useCallback(
    async (
      agentRef: string,
      selectionIntentRevisionAtRequest: number,
      options: {
        /**
         * The pending `none` selection this call serves. Adopted before the
         * first await, so a facade settling within this call already sees it.
         */
        servesNone?: PendingChatSelection
      } = {}
    ): Promise<{
      index: ChatIndex
      merged: SidebarChatEntry[]
      /**
       * The caller has made its selection (or left without one): a facade that
       * settled against the published view may now auto-select. Not called when
       * the caller was cancelled.
       */
      releaseFacade: () => void
    } | null> => {
      if (options.servesNone) {
        suppressionRevByAgentRef.current.set(agentRef, {
          rev: selectionIntentRevisionAtRequest,
          served: options.servesNone,
        })
      }
      const requestGeneration = ++requestGenerationRef.current
      const authorityScopeAtRequest = currentAuthorityScopeRef.current
      const hostAuthorityEpoch = getHostAuthorityEpoch(agentRef)
      let index: ChatIndex
      let readToken: CatalogLocalReadToken
      // One retry with a short backoff: during boot a concurrent team-switch /
      // access-catalog refresh can momentarily rebind the main-process chat
      // store, rejecting `getIndex` with "Not authenticated".
      for (let attempt = 0; ; attempt++) {
        try {
          // Taken per attempt: the unread flags set while this read is out
          // decide what the sample may say about them.
          readToken = feeds.beginLocalRead()
          index = await chatStore.getIndex(agentRef)
          break
        } catch (err) {
          if (attempt > 0) {
            console.warn('[loadChatList] failed after retry', { agentRef, err })
            return null
          }
          await new Promise(resolve => setTimeout(resolve, 300))
          if (
            selectedAgentRef.current !== agentRef ||
            requestGenerationRef.current !== requestGeneration
          ) {
            return null
          }
        }
      }
      if (
        getHostAuthorityEpoch(agentRef) !== hostAuthorityEpoch ||
        currentAuthorityScopeRef.current !== authorityScopeAtRequest ||
        isHostAccessBlocked(agentRef)
      ) {
        return {
          index,
          merged: [],
          releaseFacade: () => undefined,
        }
      }
      if (
        selectedAgentRef.current !== agentRef ||
        requestGenerationRef.current !== requestGeneration
      ) {
        return {
          index,
          merged: [...index.chats].sort(byUpdatedDesc),
          releaseFacade: () => undefined,
        }
      }
      const localIndex = toLocalIndex(index, authorityScope)
      const deleted = deletedChatIdsByAgentRef.current.get(agentRef) ?? new Set<string>()
      for (const chatId of localIndex.deletedChatIds) deleted.add(chatId)
      deletedChatIdsByAgentRef.current.set(agentRef, deleted)
      const merged = feeds
        .facadeMerged(agentRef, localIndex, readToken)
        .map(row => sidebarEntryFromRow(row))
      const intent: CatalogFacadeIntent = { rev: selectionIntentRevisionAtRequest }
      const facadeView = {
        intent,
        merged,
        requestGeneration,
        callerDone: false,
        settledByView: false,
      }
      facadeViewByAgentRef.current.set(agentRef, facadeView)
      feeds.requestHead(agentFeedKey(agentRef), { facade: intent })
      // Bound to this facade: a caller that ran for an earlier facade of the
      // agent cannot release a later one.
      const releaseFacade = () => {
        if (facadeViewByAgentRef.current.get(agentRef) !== facadeView) return
        facadeView.callerDone = true
        if (!facadeView.settledByView) return
        facadeView.settledByView = false
        settleFacadeRef.current(agentFeedKey(agentRef), intent)
      }
      return { index, merged, releaseFacade }
    },
    [authorityScope, chatStore.getIndex, feeds, getHostAuthorityEpoch, isHostAccessBlocked]
  )

  /**
   * Auto-select for a settled facade: opens the newest catalog session of the
   * agent when the user has not chosen a chat since the facade was asked for.
   * Runs once per facade, after its head published or against the published
   * view when the feed was in cooldown.
   */
  const settleFacade = (key: CatalogFeedKey, facade: CatalogFacadeIntent) => {
    if (key === 'all') return
    const agentRef = key.slice('agent:'.length)
    const facadeView = facadeViewByAgentRef.current.get(agentRef)
    if (
      selectedAgentRef.current !== agentRef ||
      isHostAccessBlocked(agentRef) ||
      // A newer facade of this agent owns the auto-select, also one still
      // reading the index: it was asked for after this one. A stale facade
      // leaves every `none` request alone; only the current one judges them.
      facadeView?.intent !== facade ||
      facadeView.requestGeneration !== requestGenerationRef.current
    ) {
      return
    }
    // A `none` request suppresses one deferred result. A served one counts only
    // for a facade asked under its revision; any other is from a superseded
    // request and goes. An unserved one (written while the head flew, maybe
    // without a re-run of the selection effect) counts while the revision has
    // not moved since this facade was asked for.
    const servedRequest = suppressionRevByAgentRef.current.get(agentRef)
    suppressionRevByAgentRef.current.delete(agentRef)
    let suppressAutoSelection = servedRequest?.rev === facade.rev
    if (
      !suppressAutoSelection &&
      pendingChatSelectionByAgentRef.current[agentRef]?.mode === 'none' &&
      host.current?.getSelectionIntentRevision() === facade.rev
    ) {
      delete pendingChatSelectionByAgentRef.current[agentRef]
      suppressAutoSelection = true
    }
    const chain = feeds.feedState(key)?.chain
    // The newest row the catalog listed, never a local-only row.
    const latestServerSession = feeds
      .visibleRows(key)
      .find(row => chain !== undefined && row.chainId === chain.id)
    const currentHost = host.current
    if (!currentHost || !latestServerSession) return
    const merged = facadeView.merged
    const activeChatId = currentHost.getActiveChatId()
    const autoSelectedChatId = currentHost.getAutoSelectedChatId()
    const selectedLocalChat = activeChatId
      ? merged.find(chat => chat.id === activeChatId)
      : undefined
    const serverIsNewerThanSelection =
      !selectedLocalChat ||
      (latestServerSession.lastActivityAt ?? 0) > (Date.parse(selectedLocalChat.updatedAt) || 0)
    if (
      (activeChatId === null || activeChatId === autoSelectedChatId) &&
      activeChatId !== latestServerSession.chatId &&
      serverIsNewerThanSelection &&
      currentHost.shouldAutoSelectLatest() &&
      currentHost.getSelectionIntentRevision() === facade.rev &&
      !suppressAutoSelection
    ) {
      currentHost.markAutoSelectedChat(latestServerSession.chatId)
      void currentHost
        .switchToChat(agentRef, latestServerSession.chatId, {
          onCurrentError: error => {
            currentHost.pushToast(
              `Could not open conversation: ${error instanceof Error ? error.message : String(error)}`,
              'error'
            )
          },
        })
        .catch(() => undefined)
    }
  }
  settleFacadeRef.current = settleFacade

  // ─── Narrow mutation API (called by the parent's remaining flows) ───

  /** Forget the selection state (logout teardown, the selected agent going away). */
  const clearList = useCallback(() => {
    pendingChatSelectionByAgentRef.current = {}
    suppressionRevByAgentRef.current.clear()
  }, [])

  /** Sidebar badge mirror of the `unreadTerminal` flag; `write` is its disk write. */
  const markUnreadInList = useCallback(
    (agentRef: string, chatId: string, write: Promise<unknown>) =>
      feeds.markUnread(agentRef, chatId, write),
    [feeds]
  )
  const clearUnreadInList = useCallback(
    (agentRef: string, chatId: string, write: Promise<unknown>) =>
      feeds.clearUnread(agentRef, chatId, write),
    [feeds]
  )

  /** A row for a chat opened before its agent's feed lists it (deep link, notification). */
  const upsertProvisionalEntry = useCallback(
    (agentRef: string, chatId: string, title: string) =>
      feeds.upsertProvisionalEntry(agentRef, chatId, title),
    [feeds]
  )

  /** A title written as is (auto-titles, a requested selection's title); never inserts. */
  const applyEntryTitle = useCallback(
    (agentRef: string, chatId: string, title: string) => feeds.applyTitle(agentRef, chatId, title),
    [feeds]
  )

  /** A server session opened on this device (hydration). */
  const upsertHydratedEntry = useCallback(
    (agentRef: string, meta: ChatMetadata, title: string) =>
      feeds.upsertHydratedEntry(agentRef, meta, title),
    [feeds]
  )

  /** Local activity on a chat (a send, a reply): it moves up in every list. */
  const bumpActivity = useCallback(
    (agentRef: string, chatId: string, updatedAt: string) =>
      feeds.bumpActivity(agentRef, chatId, Date.parse(updatedAt) || Date.now()),
    [feeds]
  )

  /** A chat created on this device (New chat, the first send's auto-create). */
  const appendNewEntry = useCallback(
    (agentRef: string, meta: ChatMetadata) => feeds.appendNewEntry(agentRef, meta),
    [feeds]
  )

  const hideAgent = useCallback((agentRef: string) => feeds.hideAgent(agentRef), [feeds])

  /**
   * A task this device started finished: the catalog may now list it, or list
   * it with new activity, so `all` and its agent's feed reload without cooldown.
   */
  const noteOwnTerminal = useCallback(
    (agentRef: string) => {
      feeds.requestHead('all', { forced: true })
      feeds.requestHead(agentFeedKey(agentRef), { forced: true })
    },
    [feeds]
  )

  /** The server's activity and title for a chat, from any feed that lists it. */
  const catalogEntryFor = useCallback(
    (agentRef: string, chatId: string) => ({
      serverActivityAt: feeds.serverActivityAt(agentRef, chatId),
      title: feeds.catalogTitle(agentRef, chatId),
    }),
    [feeds]
  )

  // ─── Pending selection API (consumed by the parent's agent-selection effect) ───

  const readPendingSelection = useCallback(
    (agentName: string): PendingChatSelection | undefined =>
      pendingChatSelectionByAgentRef.current[agentName],
    []
  )
  const writePendingSelection = useCallback(
    (agentName: string, selection: PendingChatSelection) => {
      pendingChatSelectionByAgentRef.current[agentName] = selection
    },
    []
  )
  const clearPendingSelection = useCallback(
    (agentName: string, preserveSpecificChatId?: string) => {
      const pendingSelection = pendingChatSelectionByAgentRef.current[agentName]
      // Keep a matching intent for the agent-selection effect when a direct
      // switch and route change are committed in the same turn.
      if (
        pendingSelection?.mode === 'specific' &&
        pendingSelection.chatId === preserveSpecificChatId
      )
        return
      delete pendingChatSelectionByAgentRef.current[agentName]
    },
    []
  )
  const dropTeamScopedPendingSelections = useCallback(() => {
    const pending = pendingChatSelectionByAgentRef.current
    for (const agentName of Object.keys(pending)) {
      if (pending[agentName]?.mode === 'specific') delete pending[agentName]
    }
  }, [])
  const isChatDeleted = useCallback(
    (agentRef: string, chatId: string) =>
      deletedChatIdsByAgentRef.current.get(agentRef)?.has(chatId) ?? false,
    []
  )

  // ─── Chat CRUD ───

  const handleCreateChat = useCallback(async () => {
    const agentRef = selectedAgentRef.current
    if (!agentRef) return
    const pendingSelection = readPendingSelection(agentRef)
    const activeChatIdAtCreate = host.current?.getActiveChatId() ?? null
    const chatSwitchInFlightAtCreate = host.current?.getChatSwitchInFlight() ?? false
    const selectionIntentRevision = host.current?.beginSelectionIntent()
    host.current?.clearPendingSelection(agentRef)
    const requestGeneration = requestGenerationRef.current
    const authorityScopeAtCreate = currentAuthorityScopeRef.current
    const isCurrentCreate = () =>
      selectionIntentRevision !== undefined &&
      requestGenerationRef.current === requestGeneration &&
      currentAuthorityScopeRef.current === authorityScopeAtCreate &&
      host.current?.getSelectionIntentRevision() === selectionIntentRevision
    const chatId = crypto.randomUUID()
    let meta: ChatMetadata
    try {
      meta = await chatStore.createChat(agentRef, chatId, { origin: 'local' })
    } catch (error) {
      // The failed New chat invalidated whichever selection was in flight. Restore
      // its visible conversation only while this create still owns the same scope
      // and selection revision; a newer navigation must remain authoritative.
      if (isCurrentCreate()) {
        host.current?.pushToast(
          `Could not create conversation: ${error instanceof Error ? error.message : String(error)}`,
          'error'
        )
        const restoreChatId =
          pendingSelection?.mode === 'specific'
            ? pendingSelection.chatId
            : chatSwitchInFlightAtCreate
              ? activeChatIdAtCreate
              : null
        if (restoreChatId) {
          void host.current
            ?.switchToChat(agentRef, restoreChatId, {
              onCurrentError: error => {
                host.current?.pushToast(
                  `Could not restore conversation: ${error instanceof Error ? error.message : String(error)}`,
                  'error'
                )
              },
            })
            .catch(() => undefined)
        }
      }
      throw error
    }
    if (
      selectedAgentRef.current !== agentRef ||
      requestGenerationRef.current !== requestGeneration ||
      currentAuthorityScopeRef.current !== authorityScopeAtCreate
    )
      return
    appendNewEntry(agentRef, meta)
    if (!isCurrentCreate()) return
    host.current?.markAutoSelectedChat(null)
    await host.current?.switchToChat(agentRef, chatId, {
      onCurrentError: error => {
        host.current?.pushToast(
          `Could not open conversation: ${error instanceof Error ? error.message : String(error)}`,
          'error'
        )
      },
    })
    host.current?.scrollChatToBottom()
  }, [chatStore, appendNewEntry, host, readPendingSelection])

  /**
   * Optimistic LOCAL-only title update (spec 15 §2.5 / B19). Persists to the
   * local index and every feed that lists the chat WITHOUT firing the rename RPC. Used by
   * the first-turn auto-title path (which must NOT sync an un-redacted client
   * title that would race the server's COALESCE) and, internally, by the
   * user-rename handler before it syncs.
   */
  const applyLocalTitleOnly = useCallback(
    async (agentRef: string, chatId: string, newTitle: string) => {
      if (!agentRef || !isAuthenticated) return
      const authorityScopeGeneration = authorityScopeGenerationRef.current
      const authorityScopeAtRename = currentAuthorityScopeRef.current
      const stillOwned = () =>
        authorityScopeGenerationRef.current === authorityScopeGeneration &&
        currentAuthorityScopeRef.current === authorityScopeAtRename
      const bindingGeneration = await chatStore.getBindingGeneration()
      if (!stillOwned()) return
      await chatStore.renameChat(agentRef, chatId, newTitle, bindingGeneration)
      // A rename is not activity: the row keeps its place.
      if (stillOwned()) feeds.applyTitle(agentRef, chatId, newTitle)
    },
    [chatStore, feeds, isAuthenticated]
  )
  /**
   * Sync one pending rename to the server (spec 15 §2.5). 200 confirms and clears
   * the marker; a 404 (session not materialized yet) or a network/5xx failure
   * keeps it pending — 'in-flight' (retried when a catalog page lists the
   * session) or 'offline' (retried when the host answers or on reconnect) — so the local title keeps
   * winning over the server (§2.2 E/F) until it lands. A genuine 4xx rejection
   * rolls the optimistic title back and toasts. Never logs the raw title.
   */
  const attemptRenameRpc = useCallback(
    async (entry: PendingRenameEntry, afterProofOfLife = false) => {
      const key = pendingRenameKey(entry.agentRef, entry.chatId)
      // FIX 1: never fire a duplicate PATCH for a key whose entry is already
      // sending (a flush landing during the initial/awaited attempt), and
      // FIX 2: only act on the entry that is STILL the current pending entry for
      // this key — a newer rename may have replaced it, and that newer attempt
      // owns the key from here on. Both guards use object identity.
      if (entry.sending) return
      if (pendingRenamesRef.current.get(key) !== entry) return
      entry.sending = true
      const authorityScopeGeneration = authorityScopeGenerationRef.current
      const hostAuthorityEpoch = getHostAuthorityEpoch(entry.agentRef)
      const requestStillCurrent = () =>
        authorityScopeGenerationRef.current === authorityScopeGeneration &&
        getHostAuthorityEpoch(entry.agentRef) === hostAuthorityEpoch
      const aliveAtSend = hostWakeStore?.lastAliveAt(entry.agentRef) ?? null
      try {
        await chatStore.renameSession(entry.agentRef, entry.chatId, entry.title)
        // Only clear if this attempt still owns the key (a stale 200 must never
        // delete a newer rename's marker — that would drop its case-E protection).
        settlePendingRename(key, entry)
      } catch (error) {
        if (
          isConfirmedHostAccessRevoked(error) &&
          requestStillCurrent() &&
          !isHostAccessBlocked(entry.agentRef)
        ) {
          onHostAccessRevoked(entry.agentRef)
          settlePendingRename(key, entry)
          return
        }
        if (isAuthorizationError(error)) {
          if (
            !requestStillCurrent() ||
            isHostAccessBlocked(entry.agentRef) ||
            pendingRenamesRef.current.get(key) !== entry
          ) {
            return
          }
          // Wake-free probe with the send's tolerance: only an authorization
          // answer says anything about access. A sleeping host answers 500 (504
          // on a timeout) to the forward after access already resolved, which
          // is no data, not a reason to hold the host.
          let readDenied = false
          try {
            await window.clerum.rpc.getHostStatus(entry.agentRef, undefined, {
              timeoutMs: PROBE_TIMEOUT_MS,
            })
          } catch (readError) {
            if (!requestStillCurrent() || isHostAccessBlocked(entry.agentRef)) return
            if (isConfirmedHostAccessRevoked(readError)) {
              onHostAccessRevoked(entry.agentRef)
              settlePendingRename(key, entry)
              return
            }
            readDenied = isAuthorizationError(readError)
          }
          if (
            !requestStillCurrent() ||
            isHostAccessBlocked(entry.agentRef) ||
            pendingRenamesRef.current.get(key) !== entry
          ) {
            return
          }
          if (!readDenied) {
            if (settlePendingRename(key, entry) && entry.previousTitle) {
              await applyLocalTitleOnly(entry.agentRef, entry.chatId, entry.previousTitle)
            }
            host.current?.pushToast('You do not have permission to rename this chat.', 'error')
            return
          }
          // Only the structured host denial proves revocation. A generic 403
          // may be a stale/missing write capability. If the probe is denied
          // too, preserve the existing uncertain-authority handling.
          onHostAuthorityUncertain(entry.agentRef)
          if (pendingRenamesRef.current.get(key) === entry) {
            entry.state = 'offline'
            entry.failureCount += 1
            if (entry.failureCount >= MAX_RENAME_SYNC_ATTEMPTS) {
              entry.retriesExhausted = true
            }
          }
          return
        }
        // A newer rename superseded this one: leave the key entirely to it — no
        // rollback, no re-mark (FIX 2).
        if (pendingRenamesRef.current.get(key) !== entry) return
        const kind = classifyRenameError(error)
        if (kind === 'client-error') {
          settlePendingRename(key, entry)
          // FIX 3: never roll back to an empty title (would blank the sidebar for
          // a chat that had no local cache entry). Clear the marker and let the
          // next catalog page re-resolve from the server title / placeholder.
          if (entry.previousTitle) {
            await applyLocalTitleOnly(entry.agentRef, entry.chatId, entry.previousTitle)
          }
          host.current?.pushToast(
            'Could not rename the chat. Please try a different name.',
            'error'
          )
          return
        }
        // 404 → keep 'in-flight' (retry once a catalog page lists the session);
        // anything else → 'offline' (retried when the host answers or on
        // reconnect). Never rolled back.
        entry.state = kind === 'not-found' ? 'in-flight' : 'offline'
        // R1-M1: bound the auto-retry, but count ONLY failures of the rename
        // itself. A 404 is a WAIT for the session to materialize and must
        // survive as long as that takes. A 502/503 or a waking host is the
        // host asleep, not the rename failing, unless the host had already
        // answered after this PATCH left: with the host alive the error is the
        // rename's. An unspent 502/503 of a retry fired by a proof of life
        // counts toward its own, higher cap. On
        // either budget's last failure the entry stops auto-retrying while
        // keeping its optimistic title (case E/F).
        const aliveAfterSend = hostWakeStore?.lastAliveAt(entry.agentRef) ?? null
        const hostAnsweredSince =
          aliveAfterSend !== null && (aliveAtSend === null || aliveAfterSend > aliveAtSend)
        if (kind === 'network' || (kind === 'unavailable' && hostAnsweredSince)) {
          entry.failureCount += 1
          if (entry.failureCount >= MAX_RENAME_SYNC_ATTEMPTS) {
            entry.retriesExhausted = true
          }
        } else if (kind === 'unavailable' && afterProofOfLife) {
          entry.unavailableCount += 1
          if (entry.unavailableCount >= MAX_RENAME_UNAVAILABLE_ATTEMPTS) {
            entry.retriesExhausted = true
          }
        }
      } finally {
        // Clearing on the entry object is safe even if it was deleted from the
        // Map (a superseding rename owns a different object).
        entry.sending = false
      }
    },
    [
      chatStore,
      applyLocalTitleOnly,
      getHostAuthorityEpoch,
      host,
      isHostAccessBlocked,
      onHostAccessRevoked,
      onHostAuthorityUncertain,
      settlePendingRename,
      hostWakeStore,
    ]
  )

  /**
   * Retry pending renames (spec 15 §2.5). With `inFlightKeys` (a catalog page
   * just listed those sessions) only the 'in-flight' entries (a 404 awaiting
   * the session) among them retry: a page proves the session exists, not that
   * a sleeping host is back. Without it (a host answered, or connectivity
   * returned) only the 'offline' entries retry, for `agentRef` when given.
   */
  const flushPendingRenames = useCallback(
    async ({ inFlightKeys, agentRef, afterProofOfLife = false }: RenameFlush = {}) => {
      for (const entry of [...pendingRenamesRef.current.values()]) {
        if (agentRef !== undefined && entry.agentRef !== agentRef) continue
        // FIX 1: skip a key with a PATCH already in flight (attemptRenameRpc
        // guards this too, but skipping avoids spawning a no-op).
        if (entry.sending) continue
        if (isHostAccessBlocked(entry.agentRef)) continue
        // R1-M1: an entry whose retry budget is spent keeps its optimistic
        // title but no longer PATCHes.
        if (entry.retriesExhausted) continue
        const key = pendingRenameKey(entry.agentRef, entry.chatId)
        if (inFlightKeys !== undefined) {
          // Deliberately not budgeted: counting the 404 is what silently dropped
          // a legitimate slow-to-materialize rename. A listed session whose
          // rename keeps 404ing re-PATCHes once per page — a pathological,
          // self-resolving state, preferred over dropping the rename.
          if (entry.state !== 'in-flight' || !inFlightKeys.has(key)) continue
        } else if (entry.state !== 'offline') {
          continue
        }
        await attemptRenameRpc(entry, afterProofOfLife)
      }
    },
    [attemptRenameRpc, isHostAccessBlocked]
  )

  /**
   * Explicit user rename (spec 15 §2.5 / B19): optimistic local first, then sync
   * to the server via the pending-rename queue. This is the ONLY rename path that
   * fires RPC (the auto-title path uses `applyLocalTitleOnly`).
   */
  const handleRenameChatForAgent = useCallback(
    async (agentRef: string, chatId: string, newTitle: string) => {
      if (!agentRef) return
      const authUserKeyAtRequest = authUserKeyRef.current
      const key = pendingRenameKey(agentRef, chatId)
      // FIX 2: the rollback target is the title BEFORE the pending chain began.
      // If a rename is already pending for this key, preserve its `previousTitle`
      // (the last non-pending value) rather than re-reading the index — which now
      // holds the earlier rename's UNCONFIRMED optimistic title.
      const existing = pendingRenamesRef.current.get(key)
      let previousTitle: string
      if (existing) {
        previousTitle = existing.previousTitle
      } else {
        // The last title the server reported, unless a rename settled after
        // that page: the catalog corrects the list, not the index, so the index
        // may still hold a title the server replaced. The rollback writes it to
        // disk, so only a persistable title qualifies, never a placeholder or a
        // first-turn title shown only in the list.
        const reported = serverTitleByKeyRef.current.get(key)
        if (
          reported !== undefined &&
          catalogTitleRenameState(agentRef, chatId, reported.issueSeq) === 'none'
        ) {
          previousTitle = reported.title
        } else {
          const index = await chatStore.getIndex(agentRef)
          if (authUserKeyRef.current !== authUserKeyAtRequest) return
          previousTitle = index.chats.find(c => c.id === chatId)?.title ?? ''
        }
      }
      // Replace any prior entry: this is now the current rename for the key. A
      // still-in-flight older attempt will no-op on completion (identity guard).
      // It is registered before the local write, so a catalog page handled while
      // the write runs cannot store the old server title over it (#1091 A21);
      // `sending` keeps flushes from sending the PATCH before the write lands.
      const entry: PendingRenameEntry = {
        agentRef,
        chatId,
        title: newTitle,
        previousTitle,
        state: 'in-flight',
        sending: true,
        failureCount: 0,
        unavailableCount: 0,
        retriesExhausted: false,
        settled: false,
      }
      pendingRenamesRef.current.set(key, entry)
      try {
        await applyLocalTitleOnly(agentRef, chatId, newTitle)
      } catch (error) {
        // The local title did not change, so this rename is over. When it is
        // still current, hand the key back to the rename it replaced while that
        // rename is unsettled, so its PATCH keeps protecting its title.
        if (pendingRenamesRef.current.get(key) === entry && existing && !existing.settled) {
          pendingRenamesRef.current.set(key, existing)
        } else {
          settlePendingRename(key, entry)
        }
        throw error
      }
      entry.sending = false
      if (authUserKeyRef.current !== authUserKeyAtRequest) {
        settlePendingRename(key, entry)
        return
      }
      await attemptRenameRpc(entry)
    },
    [chatStore, applyLocalTitleOnly, attemptRenameRpc, settlePendingRename, catalogTitleRenameState]
  )

  const handleRenameChat = useCallback(
    async (chatId: string, newTitle: string) => {
      const agentRef = selectedAgentRef.current
      if (!agentRef) return
      await handleRenameChatForAgent(agentRef, chatId, newTitle)
    },
    [handleRenameChatForAgent]
  )

  // Retry offline pending renames when connectivity
  // returns (spec 15 §2.5 case F).
  useEffect(() => {
    const handleOnline = () => {
      void flushPendingRenames()
    }
    window.addEventListener('online', handleOnline)
    return () => window.removeEventListener('online', handleOnline)
  }, [flushPendingRenames])

  useEffect(() => {
    flushPendingRenamesRef.current = options => {
      void flushPendingRenames(options)
    }
  }, [flushPendingRenames])

  // E16: a host that just answered can take the renames that failed while it
  // slept. Only that host's `offline` entries: an `in-flight` one (404) waits
  // for a catalog page to list its session. It shares the per-entry `sending`
  // guard with the per-page flush, so both firing together issue one PATCH.
  useEffect(() => {
    if (!hostWakeStore) return
    return hostWakeStore.subscribeHostAlive(agentRef => {
      void flushPendingRenames({ agentRef, afterProofOfLife: true })
    })
  }, [flushPendingRenames, hostWakeStore])

  const captureChatDeleteFence = useCallback(
    async (
      agentRef: string
    ): Promise<{ agentRef: string; fence: ChatDeleteFence; hostAuthorityEpoch: number }> => {
      if (!agentRef || isHostAccessBlocked(agentRef)) {
        throw new Error('Chat deletion is unavailable while host access is blocked')
      }
      const hostAuthorityEpoch = getHostAuthorityEpoch(agentRef)
      const requestScope = currentAuthorityScopeRef.current
      try {
        const fence = await chatStore.captureDeleteFence(authorityScope)
        if (
          !sameAuthorityScope(fence.authorityScope, authorityScope) ||
          hostAuthorityEpoch !== getHostAuthorityEpoch(agentRef) ||
          isHostAccessBlocked(agentRef)
        ) {
          throw new Error('Chat deletion authority changed before confirmation')
        }
        return { agentRef, fence, hostAuthorityEpoch }
      } catch (error) {
        // Confirmation belongs to the destructive operation, not the visible
        // conversation. Same-scope navigation must not hide its failure.
        if (currentAuthorityScopeRef.current === requestScope) {
          host.current?.pushToast('Could not confirm chat access. Please try again.', 'error')
        }
        throw error
      }
    },
    [authorityScope, chatStore.captureDeleteFence, getHostAuthorityEpoch, host, isHostAccessBlocked]
  )

  const handleDeleteChatForAgent = useCallback(
    async (
      agentRef: string,
      chatId: string,
      deletion: { agentRef: string; fence: ChatDeleteFence; hostAuthorityEpoch: number }
    ): Promise<ChatDeleteOutcome> => {
      if (!agentRef || !chatId) return 'stale-authority'
      if (
        deletion.agentRef !== agentRef ||
        !sameAuthorityScope(deletion.fence.authorityScope, authorityScope) ||
        deletion.hostAuthorityEpoch !== getHostAuthorityEpoch(agentRef) ||
        isHostAccessBlocked(agentRef)
      ) {
        // This is the current UI's synchronous confirmation click, not a late
        // result from the old scope. Explain why no deletion was dispatched.
        host.current?.pushToast(
          'Delete cancelled because chat access changed. Please try again.',
          'error'
        )
        return 'stale-authority'
      }
      const requestGeneration = requestGenerationRef.current
      const authorityScopeGeneration = authorityScopeGenerationRef.current
      const authorityScopeAtDelete = currentAuthorityScopeRef.current
      const stillOwned = () =>
        authorityScopeGenerationRef.current === authorityScopeGeneration &&
        currentAuthorityScopeRef.current === authorityScopeAtDelete &&
        deletion.hostAuthorityEpoch === getHostAuthorityEpoch(agentRef) &&
        !isHostAccessBlocked(agentRef)
      // Stop following any in-flight task for this chat first: ack tears down the
      // SSE + connect/watchdog timers, so a later terminal can't fire onTerminal
      // and resurrect the just-deleted chat file via appendAssistantMessage.
      const deletedKey = makeTaskKey(agentRef, chatId)
      // R5 teardown: CHAT_DELETED removes the FSM entry AND emits the
      // `coordinator_release` effect (tracker.ack) — so a later terminal can't
      // fire onTerminal and resurrect the just-deleted chat file. Dispatched
      // FIRST (before the delete), preserving the ack-before-delete ordering.
      host.current?.dispatchSession(deletedKey, { type: 'CHAT_DELETED' })
      let result: Awaited<ReturnType<typeof chatStore.deleteChat>>
      try {
        result = await chatStore.deleteChat(agentRef, chatId, deletion.fence)
      } catch {
        if (!stillOwned()) return 'stale-authority'
        // A storage/IPC rejection can also mean the main-process binding or
        // session fence changed without a renderer scope change. Verify the
        // original fence; never refresh the pending deletion onto new authority.
        let retryable = false
        try {
          const liveFence = await chatStore.captureDeleteFence(authorityScope)
          retryable =
            stillOwned() &&
            deletion.hostAuthorityEpoch === getHostAuthorityEpoch(agentRef) &&
            !isHostAccessBlocked(agentRef) &&
            sameAuthorityScope(liveFence.authorityScope, deletion.fence.authorityScope) &&
            liveFence.version === deletion.fence.version &&
            liveFence.bindingGeneration === deletion.fence.bindingGeneration &&
            liveFence.sessionGeneration === deletion.fence.sessionGeneration
        } catch {
          // An unverifiable fence is ineligible for retry; require a new request.
        }
        if (!stillOwned()) return 'stale-authority'
        host.current?.pushToast(
          retryable
            ? 'Could not delete the chat. Please try again.'
            : 'Delete cancelled because chat access changed. Please try again.',
          'error'
        )
        return retryable ? 'retryable-failure' : 'stale-authority'
      }
      // The chat is gone from storage. Its mask and its hide run before the
      // ownership guard: a team switch, a hold or a new host epoch fails the
      // guard, and a listing or a released head read before the tombstone was
      // saved would bring the chat back. The tombstone is env + user, so only a
      // change of user keeps them out of the scope now current.
      if (sameChatDeletionIdentity(deletion.fence.authorityScope, authorityScopeRef.current)) {
        const deleted = deletedChatIdsByAgentRef.current.get(agentRef) ?? new Set<string>()
        deleted.add(chatId)
        deletedChatIdsByAgentRef.current.set(agentRef, deleted)
        feeds.removeRow(agentRef, chatId)
        // The first CHAT_DELETED also cleared the catalog clock, so a page
        // published while the delete was in flight (or a table feed mounted
        // then) re-seeded the entry, possibly with a connect an OAuth completion
        // would resume. The mask above stops later pages; this clears what
        // landed before it, and only on success: a failed delete keeps a chat
        // the catalog may seed again.
        host.current?.dispatchSession(deletedKey, { type: 'CHAT_DELETED' })
      }
      hideSyncRef.current?.trigger()
      // Storage was mutated: any later exit reports the deletion as done.
      if (!stillOwned()) return 'deleted'
      host.current?.discardComposerDraft(agentRef, chatId)
      if (result.cleanupPending) {
        host.current?.pushToast(
          'Chat removed. Local transcript cleanup will retry when this team is active.',
          'info'
        )
      }
      if (requestGenerationRef.current !== requestGeneration) return 'deleted'
      // Post-await guards read the LIVE committed values (selectedAgentRef /
      // getActiveChatId), intentionally — if the user switched agent during the
      // delete IPC we must not yank a reselection into the agent they just left.
      if (selectedAgentRef.current !== agentRef) return 'deleted'

      // The navigation hint is the selected agent's list as it is now, read
      // after the await (best-effort, not the committed source of truth).
      const remaining = chatListRef.current.filter(c => c.id !== chatId)

      if (host.current?.getActiveChatId() === chatId) {
        if (remaining.length > 0) {
          const sorted = [...remaining].sort(byUpdatedDesc)
          await host.current?.switchToChat(agentRef, sorted[0]!.id, {
            onCurrentError: error => {
              host.current?.pushToast(
                `Could not open conversation: ${error instanceof Error ? error.message : String(error)}`,
                'error'
              )
            },
          })
        } else {
          // The removed destination cannot remain the visible transcript when
          // replacement creation fails. Clear only while it is still active.
          host.current?.clearActiveChat()
          await handleCreateChat()
        }
      }
      return 'deleted'
    },
    [
      authorityScope,
      chatStore,
      feeds,
      getHostAuthorityEpoch,
      isHostAccessBlocked,
      handleCreateChat,
      host,
    ]
  )

  const handleDeleteChat = useCallback(
    async (
      chatId: string,
      deletion: { agentRef: string; fence: ChatDeleteFence; hostAuthorityEpoch: number }
    ) => {
      await handleDeleteChatForAgent(deletion.agentRef, chatId, deletion)
    },
    [handleDeleteChatForAgent]
  )

  // ─── Projections ───
  //
  // The feeds filter at read time (access list, holds, tombstones), so every
  // input those filters read is a dependency: the feeds' version, the access
  // list and the hold revision.
  const selectedFeedKey = selectedAgent ? agentFeedKey(selectedAgent) : null
  const projection = useMemo(() => {
    // A row the catalog listed that this device's index does not hold: there is
    // no local transcript to read activity counters from.
    const { localRows, localEntries } = feeds.mask()
    const entryOf = (key: CatalogFeedKey) => {
      const chainId = feeds.feedState(key)?.chain.id
      return (row: CatalogFeedRow) => {
        const rowKey = `${row.agent}:${row.chatId}`
        return sidebarEntryFromRow(
          row,
          row.chainId === chainId && !localRows.has(rowKey),
          localEntries.get(rowKey)
        )
      }
    }
    const allFeed = feeds.catalogFeed('all')
    const allEntry = entryOf('all')
    const latestChatSessions: LatestSidebarChatEntry[] = allFeed.rows.map(row => ({
      ...allEntry(row),
      agentRef: row.agent,
    }))
    const selectedFeed = selectedFeedKey ? feeds.catalogFeed(selectedFeedKey) : null
    const latestOf = (key: CatalogFeedKey, rows: CatalogFeedRow[]): LatestSidebarChatEntry[] => {
      const entry = entryOf(key)
      return rows.map(row => ({ ...entry(row), agentRef: row.agent }))
    }
    const tableKey = sessionsTableFeedKey
    const tableFeed = tableKey === null ? null : feeds.catalogFeed(tableKey)
    const tableRows =
      tableKey === null || tableFeed === null ? [] : latestOf(tableKey, tableFeed.rows)
    const tableAgent =
      tableKey === null || tableKey === 'all' ? null : tableKey.slice('agent:'.length)
    const sessionsTableFeed: SessionsTableFeed | null =
      tableKey === null || tableFeed === null
        ? null
        : {
            key: tableKey,
            rows: tableRows,
            // An agent that left the access list has nothing to load: its
            // feed asks no head, and the table shows it empty, not loading.
            loading:
              tableFeed.loading &&
              (tableAgent === null || agentNamesRef.current.includes(tableAgent)),
            canPaginate: tableFeed.canPaginate,
            loadingMore: tableFeed.loadingMore,
            failureRow: tableFeed.failureRow,
            hasMore: tableFeed.hasMore,
            loadMore: tableFeed.loadMore,
            retryTail: tableFeed.retryTail,
            refresh: tableFeed.refresh,
          }
    const others: LatestSidebarChatEntry[][] = []
    if (selectedFeed && selectedFeedKey) others.push(latestOf(selectedFeedKey, selectedFeed.rows))
    if (tableKey !== null && tableKey !== 'all' && tableKey !== selectedFeedKey) {
      others.push(tableRows)
    }
    return {
      latestChatSessions,
      latestChatSessionsLoading: allFeed.loading,
      chatList:
        selectedFeed && selectedFeedKey ? selectedFeed.rows.map(entryOf(selectedFeedKey)) : [],
      chatListLoading: selectedFeed?.loading ?? false,
      chatListHasMoreRemoteSessions: selectedFeed?.hasMore ?? false,
      sessionUnion: sessionUnion(latestChatSessions, others),
      sessionsTableFeed,
      heldAgentRefs: agentNamesRef.current.filter(agentRef =>
        isHostAccessBlockedRef.current(agentRef)
      ),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    feeds,
    feedsVersion,
    selectedFeedKey,
    sessionsTableFeedKey,
    agentNamesKey,
    hostAuthorityRevision,
  ])
  const chatListRef = useRef(projection.chatList)
  chatListRef.current = projection.chatList

  return {
    // State (public contract, re-exported unchanged by the parent).
    chatList: projection.chatList,
    chatListLoading: projection.chatListLoading,
    chatListHasMoreRemoteSessions: projection.chatListHasMoreRemoteSessions,
    latestChatSessions: projection.latestChatSessions,
    latestChatSessionsLoading: projection.latestChatSessionsLoading,
    sessionUnion: projection.sessionUnion,
    sessionsTableFeed: projection.sessionsTableFeed,
    heldAgentRefs: projection.heldAgentRefs,
    mountSessionsTableFeed,
    hideAgent,
    // CRUD (public contract).
    handleCreateChat,
    handleRenameChat,
    handleRenameChatForAgent,
    applyLocalTitleOnly,
    captureChatDeleteFence,
    handleDeleteChat,
    handleDeleteChatForAgent,
    // Facade (parent agent-selection effect).
    loadChatList,
    clearList,
    // Narrow mutation ops (parent flows).
    markUnreadInList,
    clearUnreadInList,
    upsertProvisionalEntry,
    applyEntryTitle,
    upsertHydratedEntry,
    bumpActivity,
    appendNewEntry,
    noteOwnTerminal,
    catalogEntryFor,
    // Pending selection.
    readPendingSelection,
    writePendingSelection,
    clearPendingSelection,
    dropTeamScopedPendingSelections,
    isChatDeleted,
  }
}
