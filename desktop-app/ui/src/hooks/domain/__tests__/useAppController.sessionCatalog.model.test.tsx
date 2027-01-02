// @vitest-environment jsdom
/**
 * Model-based oracle of the session lists (`all` and the selected agent's
 * feed) over the REAL app controller (`useAppController`). The only fake is
 * the `window.clerum` bridge: a session catalog per team whose pages are
 * encoded and parsed by the contract (`fakeCatalogServer`), the real chat store
 * behind `chat.getIndex`/`chat.create`, transcripts parsed by the real RPC
 * client. `fc.scheduler()` owns every catalog request, local index read,
 * tombstone listing and transcript read, so the holes of the list flow resolve
 * in an order fast-check chooses. The clock moves only with the commands.
 *
 * Reference model. Trivial and independent of `catalogFeeds`: after a head
 * that nothing else races (`FinalHead`: past every cooldown and rate-limit
 * window, focus, drain), each list is the first catalog page of the current
 * team, filtered by access (agent list, holds) and joined with the chats
 * created on this device, ordered `(lastActivityAt desc, agent, chatId)`, each
 * row at `max(local, server)` with the local side read from the real store.
 * Holds are read from the controller as an input, like the clock.
 *
 * Probes, which only record and delegate:
 * - `createCatalogFeeds`: the engine, to drive `loadMore` on the sidebar's and
 *   the selected agent's feeds directly, and each publication;
 * - `createSessionFsmStore`: every dispatch with the entry before and after,
 *   and the store, to read the FSM at rest.
 *
 * Invariants checked here:
 * - T-R1 at rest: a rename the host holds (`RenamePending`) shows on every row
 *   of its chat in either list, also rows a feed added after the rename;
 * - L1 after `FinalHead`, which includes L-F1: a chat created here whose first
 *   send failed or was withdrawn stays listed past the grace (the model knows
 *   which chats the server took from its own commands, not from the index);
 *   S1 and S3 (scope) at rest after every settled
 *   command; S3 (no head published under a lower `issueSeq`) per publication;
 * - S4 and L7 per catalog dispatch, against the rule as the invariant states it;
 *   S11 at rest; S7 (no OS notification) always;
 * - L8, S10, K7 around the OAuth completion (E24);
 * - L3-del for a chat whose `chat:delete` resolved (E5, held by the scheduler):
 *   no catalog page creates or changes its entry, and at rest it has no
 *   `catalog` entry and no connect an OAuth completion would resume (the hide
 *   sync's L3 is a different invariant, below);
 * - S6 for commands that are not a user selection;
 * - K1 (no `rpc:listSessions` ever; no wake from list commands) and K3 (head
 *   spacing per feed, nothing inside Retry-After, one tail per `loadMore`).
 *
 * Hide sync (F5): deletions (E5) through the real controller, a hide made on
 * another device, and failing hides (429, 5xx, 400). `fc.scheduler()` also
 * owns `chat:delete` (H7), the unacknowledged listing, the hide POST (H8) and
 * the ack (H9). Deleted chats leave the model's lists from the moment storage
 * answers. Invariants:
 * - S2 per publication and at rest: a chat whose delete resolved is never
 *   visible again in either list;
 * - S5 per ack: the ack's identity is the one main is bound to;
 * - L3 after `FinalHead`: every tombstone of the user is acknowledged, or the
 *   hide sync holds a timer to send it again (a back-off or window still open
 *   past the final head); every one the catalog did not reject is hidden there.
 *   The sync's timers are real and only `Date` moves with the commands, so a
 *   probe records them and `FinalHead` fires the ones the clock has passed, in
 *   place of the wall time that would have fired them; `online` comes after L3
 *   is judged, so it never stands in for a timer.
 * A chat created here that no server turn proved and is then deleted still
 * sends its hide: the catalog takes a key it never listed, and the chat never
 * shows again (S2, L3), also when the catalog lists it after the delete. A
 * property of its own drives those deletes (the full mix reaches them rarely).
 *
 * All sessions table (F6): a table hook renders alongside the controller, as
 * `AllSessionsPage` does, while the sessions tab is the active route: it mounts
 * its filter's feed and pages it with the real auto-pagination hook, treating
 * the table as `TABLE_ROWS` rows high (the sentinel is on screen while fewer
 * rows are visible). It also reads the presentation hook over the session
 * union. Invariants:
 * - L5 after `FinalHead`: the table holds the filtered catalog up to a screen
 *   or to its end, with no hole; at rest, a table with its sentinel on screen
 *   cannot page (the auto-pagination ran);
 * - K5 per tail request: at most one tail of the current chain in flight per
 *   feed, no cursor asked again once answered, no tail after a failed one in
 *   the same chain;
 * - S8 at rest: labels unique over the union, every visible row (sidebar,
 *   selected agent, table) labelled, a chat of `all` titled as `all` has it;
 * - K6 at rest: the allocator ran at most once per distinct input.
 *
 * Races, a second property over the same model: commands that lay out a hole
 * the commands above reach only by chance, leaving every read in flight for
 * the scheduler to order — heads of two feeds across a catalog change (S4,
 * S3), a hold and release with a head in flight (S1), a delete across a hold
 * or a team switch (with sessions both teams' catalogs list, as the user's
 * catalog does), and local writes on a chat opened from the
 * catalog: a send, with or without its terminal, or the terminal of a task
 * the server was running (L1 over hydrated entries), whose activity the
 * catalog takes up when its outbox catches up. Per run, catalog pages
 * and tombstone listings read their source either when they leave or when
 * they answer: only the first lets a page or a listing carry a state older
 * than a change that lands while it is in flight.
 *
 * Seed: LIST_MODEL_SEED / LIST_MODEL_RACES_SEED (fixed defaults),
 * LIST_MODEL_PATH / LIST_MODEL_RACES_PATH to replay one run, LIST_MODEL_RUNS
 * (default below) for the run count of each.
 */
import { useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import fc, { type Scheduler } from 'fast-check'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { DESKTOP_ROUTES } from '@constants/navigation'
import { CATALOG_LAG_GRACE_MS, CATALOG_PAGE_LIMIT } from '@constants/sessionCatalog'
import { useCatalogAutoPaginate } from '@hooks/useCatalogAutoPaginate'
import { useSessionPresentationOf } from '@hooks/useSessionPresentation'
import { dbRow, serverOrder, suspendedHostRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { sessionPresentationKey } from '@lib/agentDisplayLabels'
import { RpcProxyClient } from '../../../../../src/rpcProxyClient'
import type {
  ApprovalDecisionResult,
  CatalogSessionsQuery,
  ChatAuthorityScope,
  ChatDeleteFence,
  ChatTombstoneAck,
  SessionMessagesResult,
} from '../../../../../src/types'
import type { useAppController } from '../../useAppController'
import { currentCatalogSequence } from '../../useChatStore'
import type { CatalogFeeds } from '../catalogFeeds'
import type { CatalogPublication } from '../catalogFeeds.types'
import type { SessionFsmEvent, SessionFsmState, SessionFsmStore } from '../sessionFsm'
import { useAgentsDataController } from '../useAgentsDataController'
import type { SessionsTableFeed } from '../useChatListController'
import {
  type AppControllerClerumHandle,
  type RenderAppControllerResult,
  installAppControllerClerum,
  renderAppController,
} from './__fixtures__/appControllerHarness'
import { serverSessionMessages } from './__fixtures__/catalogFixtures'
import {
  type FakeCatalogServer,
  createFakeCatalogServer,
  hideBadRequest,
  hideRateLimited,
  hideServerError,
  invalidCursor,
  rateLimited,
  serverError,
} from './__fixtures__/fakeCatalogServer'
import { hostAdmissionAck } from './__fixtures__/hostAdmissionAck'
import { ipcHostAccessRevoked, ipcHttpError, wrapLikeElectronIpc } from './__fixtures__/ipcErrors'
import { type MockClerum, uninstallMockClerum } from './__fixtures__/mockClerum'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const RUNS = Number(process.env.LIST_MODEL_RUNS ?? 100)
const SEED = Number(process.env.LIST_MODEL_SEED ?? 38_420)
const RACES_SEED = Number(process.env.LIST_MODEL_RACES_SEED ?? 38_421)
const A = 'agent-a'
const B = 'agent-b'
const C = 'agent-c'
const X = 'monday'
const Y = 'notion'
type Agent = typeof A | typeof B | typeof C
type Team = 'team-1' | 'team-2'
const MINUTE = 60_000
/** Past the feeds' 30 s head cooldown. */
const PAST_COOLDOWN_MS = 31_000
/** Past every head back-off (5 min) and rate-limit window. */
const PAST_EVERY_WINDOW_MS = 6 * MINUTE
const HEAD_COOLDOWN_MS = 30_000
const RETRY_AFTER_S = 10
/** The identity another device hides with: the catalog keys hidden keys by user only. */
const HIDE_OWNER: ChatAuthorityScope = {
  environmentKey: 'other-device',
  userId: 'user',
  teamId: null,
}
/** The OAuth completion buffer keeps a completion this long. */
const OAUTH_BUFFER_TTL_MS = 45_000

// ─── Probes ───────────────────────────────────────────────────────────────────

type Dispatch = {
  key: string
  event: SessionFsmEvent
  before: SessionFsmState | undefined
  after: SessionFsmState | undefined
  at: number
}

const probe = vi.hoisted(() => ({
  feeds: null as null | CatalogFeeds,
  fsm: null as null | SessionFsmStore,
  onPublish: null as null | ((publication: CatalogPublication) => void),
  /** Facades settled (head published with one, or against the view): may auto-select. */
  facadesSettled: 0,
  onDispatch: null as null | ((dispatch: Dispatch) => void),
  onLocalActivity: null as null | ((agent: string, chatId: string, at: number) => void),
  onLocalKnown: null as null | ((agent: string, chatId: string) => void),
  onReset: null as null | (() => void),
}))

/** Runs of the label allocator (`agentDisplayLabels`), read by K6. */
const allocator = vi.hoisted(() => ({ agents: 0, sessions: 0 }))
vi.mock('@lib/agentDisplayLabels', async importOriginal => {
  const mod = await importOriginal<typeof import('@lib/agentDisplayLabels')>()
  return {
    ...mod,
    agentDisplayLabels: (...args: Parameters<typeof mod.agentDisplayLabels>) => {
      allocator.agents += 1
      return mod.agentDisplayLabels(...args)
    },
    sessionDisplayLabels: (...args: Parameters<typeof mod.sessionDisplayLabels>) => {
      allocator.sessions += 1
      return mod.sessionDisplayLabels(...args)
    },
  }
})

// Main's IPC module, only to derive the cursor sanitizer's rejection.
type IpcHandler = (event: unknown, payload?: unknown) => Promise<unknown>
const electron = vi.hoisted(() => ({ handlers: new Map<string, IpcHandler>() }))
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(), getAllWindows: vi.fn(() => []) },
  Notification: vi.fn(),
  app: { on: vi.fn(), getPath: vi.fn(), getVersion: vi.fn(), isReady: vi.fn(() => false) },
  clipboard: { writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      electron.handlers.set(channel, handler)
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
}))
vi.mock('../../../../../src/appService', () => ({ AppService: class {} }))

vi.mock('../catalogFeeds', async importOriginal => {
  const mod = await importOriginal<typeof import('../catalogFeeds')>()
  return {
    ...mod,
    createCatalogFeeds: (deps: Parameters<typeof mod.createCatalogFeeds>[0]) => {
      // Only the engine of the mounted controller reports to the model.
      const feeds: CatalogFeeds = mod.createCatalogFeeds({
        ...deps,
        onPublish: publication => {
          if (probe.feeds?.dispose === feeds.dispose) {
            probe.onPublish?.(publication)
            if (publication.kind === 'head' && publication.facade !== null) {
              probe.facadesSettled += 1
            }
          }
          deps.onPublish(publication)
        },
        onFacadeSettled: (key, facade) => {
          if (probe.feeds?.dispose === feeds.dispose) probe.facadesSettled += 1
          deps.onFacadeSettled(key, facade)
        },
      })
      probe.feeds = feeds
      // E10 as the controller emits it: local activity the feeds must reflect.
      const probed: CatalogFeeds = {
        ...feeds,
        bumpActivity: (agent, chatId, at) => {
          if (probe.feeds === probed) probe.onLocalActivity?.(agent, chatId, at)
          feeds.bumpActivity(agent, chatId, at)
        },
        appendNewEntry: (agent, meta) => {
          if (probe.feeds === probed) probe.onLocalKnown?.(agent, meta.id)
          feeds.appendNewEntry(agent, meta)
        },
      }
      probe.feeds = probed
      return probed
    },
  }
})

/**
 * Timers the hide sync armed (retry, rate-limit window, back-off, batch
 * pause), each owned by the sync that armed it: delegated, and recorded so
 * `FinalHead` can fire the ones the moved clock has passed.
 */
type HideTimer = {
  owner: number
  dueAt: number
  state: 'armed' | 'fired' | 'cleared'
  handle: unknown
  callback: () => void
}
const hideTimers = vi.hoisted(() => ({
  list: [] as HideTimer[],
  /** The sync of the mounted controller (the last one created). */
  owner: 0,
  /**
   * Index of the first timer armed once no fault can reach a hide any more
   * (the final head, after its faults are cleared and in-flight work drains).
   * Only a timer armed before it may excuse a tombstone (L3): a later one is
   * the sync failing on its own.
   */
  faultFreeFrom: Number.POSITIVE_INFINITY,
  clearTimer: null as null | ((handle: unknown) => void),
}))
vi.mock('../hiddenSessionsSync', async importOriginal => {
  const mod = await importOriginal<typeof import('../hiddenSessionsSync')>()
  return {
    ...mod,
    createHiddenSessionsSync: (deps: Parameters<typeof mod.createHiddenSessionsSync>[0]) => {
      const owner = ++hideTimers.owner
      hideTimers.clearTimer = deps.clearTimer
      return mod.createHiddenSessionsSync({
        ...deps,
        setTimer: (callback, ms) => {
          const timer: HideTimer = {
            owner,
            dueAt: deps.now() + ms,
            state: 'armed',
            handle: null,
            callback,
          }
          timer.handle = deps.setTimer(() => {
            if (timer.state !== 'armed') return
            timer.state = 'fired'
            callback()
          }, ms)
          hideTimers.list.push(timer)
          return timer
        },
        clearTimer: handle => {
          const timer = handle as HideTimer
          if (timer.state === 'armed') timer.state = 'cleared'
          deps.clearTimer(timer.handle)
        },
      })
    },
  }
})

vi.mock('../sessionFsm', async importOriginal => {
  const mod = await importOriginal<typeof import('../sessionFsm')>()
  return {
    ...mod,
    createSessionFsmStore: (options: Parameters<typeof mod.createSessionFsmStore>[0]) => {
      const store = mod.createSessionFsmStore(options)
      // A listener may dispatch from inside a notify (the OAuth completion
      // buffer does). Each dispatch is recorded at its own first notify, before
      // any nested one, with the entry as its own event left it.
      type Frame = {
        key: string
        event: Parameters<SessionFsmStore['dispatch']>[1]
        before: ReturnType<SessionFsmStore['getState']>
        recorded: boolean
      }
      const frames: Frame[] = []
      const record = (frame: Frame) => {
        frame.recorded = true
        // A store of an unmounted controller (a previous run, or before a
        // restart) still settles its reads: not the model's.
        if (probe.fsm !== probed) return
        probe.onDispatch?.({
          key: frame.key,
          event: frame.event,
          before: frame.before,
          after: store.getState(frame.key),
          at: Date.now(),
        })
      }
      store.subscribe(() => {
        const frame = frames[frames.length - 1]
        if (frame && !frame.recorded) record(frame)
      })
      const probed: SessionFsmStore = {
        ...store,
        dispatch(key, event) {
          const frame: Frame = { key, event, before: store.getState(key), recorded: false }
          frames.push(frame)
          try {
            return store.dispatch(key, event)
          } finally {
            frames.pop()
            if (!frame.recorded) record(frame)
          }
        },
        reset() {
          store.reset()
          if (probe.fsm === probed) probe.onReset?.()
        },
      }
      probe.fsm = probed
      return probed
    },
  }
})

const DEBUG = process.env.LIST_MODEL_DEBUG === '1'
/** What the runs of one property reached, to see the oracle is not vacuous. */
const tally = new Map<string, number>()
function count(what: string, n = 1) {
  tally.set(what, (tally.get(what) ?? 0) + n)
}
/** Always counted: what the liveness witnesses of the model test read. */
const witnessed = new Map<string, number>()
function witness(what: string, n = 1) {
  witnessed.set(what, (witnessed.get(what) ?? 0) + n)
  count(what, n)
}
/**
 * The run's trace travels with its failure: a replayed path need not
 * reproduce it, since the real chat store's disk I/O is not scheduled.
 */
let traceLines: string[] = []
function debug(line: string) {
  traceLines.push(line)
  if (traceLines.length > 600) traceLines.shift()
  if (DEBUG) process.stderr.write(`${line}\n`)
}

// ─── All sessions table ──────────────────────────────────────────────────────

/** The table's height in rows: its sentinel is on screen while fewer are visible. */
const TABLE_ROWS = 70

const identities = new WeakMap<object, number>()
let nextIdentity = 0
function identity(value: object) {
  let id = identities.get(value)
  if (id === undefined) {
    id = ++nextIdentity
    identities.set(value, id)
  }
  return id
}

/** What the table and the presentation hook saw in the last render. */
const tableProbe = {
  open: false,
  filter: null as string | null,
  feed: null as SessionsTableFeed | null,
  presentation: null as ReturnType<typeof useSessionPresentationOf> | null,
  /** Distinct allocator inputs the renders saw (K6). */
  agentInputs: new Set<string>(),
  sessionInputs: new Set<string>(),
}

function resetTableProbe() {
  tableProbe.open = false
  tableProbe.filter = null
  tableProbe.feed = null
  tableProbe.presentation = null
  tableProbe.agentInputs.clear()
  tableProbe.sessionInputs.clear()
  allocator.agents = 0
  allocator.sessions = 0
}

/**
 * The All sessions table without its markup: while the sessions tab is the
 * active route it mounts its filter's feed and pages it with the real
 * auto-pagination hook, its sentinel on screen while fewer than `TABLE_ROWS`
 * rows show. It reads the presentation hook over the session union.
 */
function useModelTable(vm: ReturnType<typeof useAppController>) {
  const tab = vm.activeWorkspaceTab?.kind === 'sessions' ? vm.activeWorkspaceTab : undefined
  const open = vm.navItem === DESKTOP_ROUTES.sessions && tab !== undefined
  const filter = tab?.sessions?.agentFilter ?? null
  const mount = vm.mountSessionsTableFeed
  useEffect(() => (open ? mount(filter) : undefined), [open, filter, mount])
  const key = filter === null ? 'all' : `agent:${filter}`
  const feed = open && vm.sessionsTableFeed?.key === key ? vm.sessionsTableFeed : null
  useCatalogAutoPaginate(feed, feed !== null && !feed.loading && feed.rows.length < TABLE_ROWS)
  const { agentDisplayByName, agentNames } = useAgentsDataController()
  const presentation = useSessionPresentationOf(vm.latestChatSessions, vm.sessionUnion)
  tableProbe.agentInputs.add(`${identity(agentDisplayByName)}|${identity(agentNames)}`)
  tableProbe.sessionInputs.add(`${identity(vm.sessionUnion)}|${identity(presentation.agentLabels)}`)
  tableProbe.open = open
  tableProbe.filter = filter
  tableProbe.feed = feed
  tableProbe.presentation = presentation
}

// ─── Real side ────────────────────────────────────────────────────────────────

type CatalogCall = {
  feed: string
  cursor: string | undefined
  at: number
  command: number
}

type Real = {
  clerum: MockClerum
  handle: AppControllerClerumHandle
  app: RenderAppControllerResult
  scheduler: Scheduler
  clock: { offset: number }
  servers: Record<Team, FakeCatalogServer>
  /** The team whose catalog answers: flips when `team.switch` resolves. */
  serverTeam: Team
  agentNames: Agent[]
  local: Map<
    string,
    {
      agent: string
      chatId: string
      at: number
      unsent: boolean
      origin: string | undefined
      fromServer: boolean
      /** A witness only (the model never reads it): the mark is on disk. */
      markOnDisk: boolean
    }
  >
  /** Local activity (E10) this engine saw; a new engine starts from the index again. */
  bumps: Map<string, number>
  /** Keys with any local activity ever (E10 in the feeds, or a transcript write). */
  everActive: Set<string>
  /** When each host was last held (S1 by epoch). */
  holdAt: Map<string, number>
  headsPublished: Array<{ key: string; command: number }>
  /** The catalog each feed's last published head was answered from. */
  headRows: Map<string, SessionCatalogDbRow[]>
  /** Every head the server answered: the catalog then, and the page it sent. */
  /** Order of head calls and local stamps, as the engine's sequence orders them. */
  order: number
  headOrder: Map<string, number>
  bumpOrder: Map<string, number>
  headCalls: Array<{
    order: number
    feed: string
    issuedTeam: Team
    rows: SessionCatalogDbRow[]
    items?: Array<{ agent: string; chatId: string; lastActivityAt?: string }>
  }>
  /** Chats with local activity while no feed held them: either way is accepted. */
  unloadedActivity: Set<string>
  /** Unsent local chats this engine announced (E10). */
  known: Set<string>
  /**
   * Chats whose first send the host accepted (`SendFirst`). Every chat created
   * here comes from a model command, so the chats the server never took are the
   * ones created here minus these: never read from the field under test. The
   * disk marks an accepted chat at once, a live row only from the next index
   * read or a page that lists it (an accepted gap), so its row is accepted either way.
   */
  acceptedHere: Set<string>
  /** Chats created here whose first send was answered at once, with no task. */
  answeredHere: Set<string>
  /**
   * Chats created here that a published page listed with messages: the
   * catalog proved the server took them, and the mark reaches the index.
   */
  catalogProven: Set<string>
  /** Chats created here that the fake catalog listed at some point. */
  listedHere: Set<string>
  /** The next mark main gets is answered without being written (`MarkLost`). */
  loseNextMark: boolean
  /** Chats whose mark was lost in the current scope: only its memory has them. */
  marksLost: Set<string>
  /**
   * Chats whose mark was lost in an earlier scope (or before a restart): the
   * disk still lacks it, so they may show as drafts again (an accepted gap).
   */
  marksLostEarlier: Set<string>
  /** Renames whose PATCH the host never answers (E12 pending): key → title. */
  pendingTitles: Map<string, string>
  /** Titles whose PATCH the fake host holds. */
  retainedTitles: Set<string>
  /** Hydrations of each chat counted at the last rest. */
  loadsSeen: Map<string, number>
  /** The rest (command number) at which a hydration of the chat was last seen landed. */
  hydratedAtRest: Map<string, number>
  nextId: number
  // Faults for the next request of a kind.
  failNextHead: boolean
  rateLimitNext: boolean
  rejectNextTail: boolean
  failNextTail: boolean
  staleNextTail: boolean
  longNextCursor: boolean
  // Ledger.
  command: number
  /**
   * K3 credits per feed: each forced trigger allows one head inside the
   * cooldown, before or after a head past it (a release can follow the
   * selection's own head). At most two are pending: a trigger deferred behind
   * a head in flight, and the next one.
   */
  forcedCredits: Map<string, number>
  atRest: boolean
  calls: CatalogCall[]
  retryUntil: number
  lastHeadSeq: Map<string, number>
  approves: Array<{ agent: string; taskId: string; requestId: string }>
  violations: string[]
  fsmModel: Map<string, { lastLocalAt: number | null; lastAppliedSeq: number }>
  /** OAuth completions (E24); a buffered one stays alive for its TTL. */
  completions: Array<{ server: string; at: number; buffered: boolean }>
  expectedDecides: Array<{ key: string; requestId: string }>
  decided: Array<{ key: string; requestId: string }>
  failures: {
    server: Error
    rateLimit: Error
    cursor: Error
    longCursor: Error
    revoked: Error
    sendRefused: Error
    notPending: ApprovalDecisionResult
    hideRateLimit: Error
    hideServer: Error
    hideBadRequest: Error
  }
  /** K7: transcript reads and wakes when the completion fired, checked at the first decide. */
  k7: { loads: number; wakes: number; checked: boolean }
  /** Tails as they left the renderer, with their chain and outcome (K5). */
  tails: Array<{
    feed: string
    chainId: number
    cursor: string
    state: 'pending' | 'ok' | 'failed' | 'rateLimited'
  }>
  /** Chats whose `chat:delete` resolved (H7): out of every list from then on (S2). */
  deleted: Set<string>
  /** The next hide POST fails this way. */
  hideFault: null | 'rateLimit' | 'server' | 'badRequest'
  /** End of the Retry-After of a hide answered with 429: no hide POST before it. */
  hideRetryUntil: number
  /** The catalog's hidden cap is full until the next hide POST meets it. */
  hideCapFull: boolean
  /** A capped hide was answered in this run: later hides are judged hidden (L3). */
  hideCapMet: boolean
  /** Keys the catalog answered `hidden_limit`: settled by their ack, never sent again (L3). */
  hideLimitedKeys: Set<string>
  /**
   * Chats created here whose delete started while no server turn of theirs was
   * known: the delete still sends their hide.
   */
  deletedUnacknowledged: Set<string>
  /** Chats a `SendFirst` created here, whatever its outcome. */
  sentFirstHere: Set<string>
  /** Hide POSTs that carried each of those chats. */
  hideSendsOf: Map<string, number>
  /** `chat:getIndex` answers without the scheduler (a held gesture's own reads). */
  indexUnscheduled: boolean
  /**
   * Local writes the session catalog has not caught up with yet: control-api's
   * outbox raises the session's activity to the write's instant, some time
   * after the write. Key → that instant.
   */
  outboxPending: Map<string, number>
  /**
   * Tasks whose end the outbox has not brought to the catalog yet: until it
   * catches up, the session still reads as running that task. Key → task.
   */
  outboxEndsTask: Map<string, string>
  /** The team main was bound to when each catalog request left, by `issueSeq`. */
  issuedTeamBySeq: Map<number, Team>
  /**
   * While L1 is judged: the local stamp the view shows for a chat the engine
   * and the index stamped differently.
   */
  stampChoice: Map<string, number>
  /**
   * Catalog pages and tombstone listings read their source when they leave and
   * only their answer waits for the scheduler, as a server or main answering a
   * request that the network or the IPC then holds. Otherwise they read it when
   * the scheduler lets them answer.
   */
  readAtIssue: boolean
  /** Chats whose `chat:delete` is still held by the scheduler. */
  deleting: Set<string>
}

function view(real: Real) {
  return real.app.result.current
}

function violation(real: Real, rule: string, detail: string) {
  real.violations.push(`${rule}: ${detail}`)
}

/**
 * Chat ids are unique per run: a controller of an earlier run can still fire a
 * real timer and write through `window.clerum`, and must not reach this run's chats.
 */
let runId = 0

function teamPrefix(team: Team) {
  return `${team === 'team-1' ? 't1' : 't2'}r${runId}-`
}

/**
 * Sessions both teams' catalogs list. The catalog is the user's: a team only
 * decides which hosts it may show, so a session of a host both teams grant is
 * in both (control-api `readService` LIST_SQL).
 */
function sharedPrefix() {
  return `shr${runId}-`
}

function currentServerTeam(real: Real): Team {
  return view(real).getCurrentTeamId() === 'team-2' ? 'team-2' : 'team-1'
}

function serverRow(real: Real, agent: string, chatId: string) {
  for (const team of ['team-1', 'team-2'] as const) {
    const row = real.servers[team].rows().find(r => r.hostRef === agent && r.chatId === chatId)
    if (row) return row
  }
  return undefined
}

function now() {
  return Date.now()
}

/**
 * A session changes on the server: the catalog is the user's, so every team
 * whose catalog lists it (a shared session) answers with the new row.
 */
function replaceRow(
  real: Real,
  target: { hostRef: string; chatId: string },
  next: SessionCatalogDbRow
) {
  for (const server of Object.values(real.servers)) {
    const rows = server.rows()
    if (!rows.some(r => r.hostRef === target.hostRef && r.chatId === target.chatId)) continue
    server.setRows(
      rows.map(r => (r.hostRef === target.hostRef && r.chatId === target.chatId ? next : r))
    )
  }
}

async function settle(rounds = 1) {
  for (let round = 0; round < rounds; round += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0))
    })
  }
}

/**
 * The real chat store's disk work is not scheduled: rest also waits for it, or
 * a create would land commands later than the one that started it.
 */
const storeIo = new Set<Promise<unknown>>()

function trackStoreIo(clerum: MockClerum) {
  const chat = clerum.chat as unknown as Record<string, ReturnType<typeof vi.fn>>
  for (const name of [
    'create',
    'delete',
    'loadMessages',
    'appendMessages',
    'upsertMessages',
    'removeMessages',
    'markServerAcknowledged',
  ]) {
    const fn = chat[name]!
    const impl = fn.getMockImplementation() as (...args: unknown[]) => unknown
    fn.mockImplementation((...args: unknown[]) => {
      const work = Promise.resolve(impl(...args))
      const tracked = work.finally(() => storeIo.delete(tracked))
      tracked.catch(() => undefined)
      storeIo.add(tracked)
      return work
    })
  }
}

async function storeIdle() {
  for (let round = 0; storeIo.size > 0; round += 1) {
    if (round === 20) throw new Error(`chat store I/O did not settle (${storeIo.size} in flight)`)
    await act(async () => {
      await Promise.race([
        Promise.allSettled([...storeIo]),
        new Promise(resolve => setTimeout(resolve, 1_000)),
      ])
    })
  }
}

async function drain(real: Real) {
  for (let round = 0; round < 80; round += 1) {
    await settle(3)
    await storeIdle()
    if (real.scheduler.count() === 0) {
      await settle(6)
      await storeIdle()
      if (real.scheduler.count() === 0 && storeIo.size === 0) return
    }
    await act(async () => {
      await real.scheduler.waitAll()
    })
  }
  throw new Error(`the scheduler did not drain\n${real.scheduler.report().join('\n')}`)
}

async function release(real: Real, releases: number) {
  for (let step = 0; step < releases && real.scheduler.count() > 0; step += 1) {
    await act(async () => {
      await real.scheduler.waitOne()
    })
    await settle()
  }
}

// ─── FSM probe: S4, L7, S10, L8 (buffer) per dispatch ─────────────────────────

/** The connect an entry waits on: its local descriptor, or else the catalog's. */
function connectOf(
  state: SessionFsmState | undefined
): { server: string; requestId: string; taskId?: string } | null {
  if (state?.phase !== 'awaiting_approval') return null
  const local = state.pendingApproval
  if (local) {
    return local.reason === 'connect_required' && local.mcpServerName
      ? { server: local.mcpServerName, requestId: local.requestId }
      : null
  }
  const connect = state.catalogConnect
  return connect
    ? { server: connect.mcpServerName, requestId: connect.requestId, taskId: connect.taskId }
    : null
}

function onDispatch(real: Real, d: Dispatch) {
  const entry = real.fsmModel.get(d.key) ?? { lastLocalAt: null, lastAppliedSeq: 0 }
  real.fsmModel.set(d.key, entry)
  const event = d.event
  // L8 (buffer arm): an entry that comes to wait on a connect while a buffered
  // completion of that server lives must be decided.
  const waits = connectOf(d.after)
  if (
    waits &&
    event.type !== 'APPROVAL_DECIDED' &&
    connectOf(d.before)?.requestId !== waits.requestId &&
    real.completions.some(
      c => c.buffered && c.server === waits.server && d.at - c.at < OAUTH_BUFFER_TTL_MS
    )
  ) {
    real.expectedDecides.push({ key: d.key, requestId: waits.requestId })
    count('L8 buffered targets')
  }
  const detail =
    event.type === 'CATALOG_SNAPSHOT'
      ? ` seq=${event.issueSeq} issued=${event.issuedAt} pending=${event.pendingApproval}`
      : ''
  debug(
    `  fsm ${d.key} ${event.type}${detail} at=${d.at} changed=${d.after !== d.before} ` +
      `phase=${d.before?.phase}->${d.after?.phase} local=${entry.lastLocalAt} applied=${entry.lastAppliedSeq}`
  )
  if (event.type === 'CATALOG_SNAPSHOT') {
    // L3-del: the catalog neither creates nor changes the entry of a deleted chat.
    const chat = d.key.replace('::', ':')
    if (real.deleting.has(chat) && d.after !== d.before) witness('catalog re-seed inside a delete')
    if (real.deleted.has(chat)) {
      count('L3-del pages of deleted chats')
      if (d.after !== d.before) {
        violation(real, 'L3-del', `${d.key}: a page changed the entry of a deleted chat`)
      }
    }
    // A page still running a task this device saw end: the outbox lags (S4).
    const lagging = real.outboxEndsTask.get(d.key.replace('::', ':'))
    if (
      lagging !== undefined &&
      d.before?.phase !== 'processing' &&
      event.activeTaskId === lagging
    ) {
      count('pages of an ended task the outbox lags')
    }
    const withinGrace =
      entry.lastLocalAt !== null && event.issuedAt - entry.lastLocalAt < CATALOG_LAG_GRACE_MS
    const applicable = event.issueSeq > entry.lastAppliedSeq && !withinGrace
    if (!applicable) {
      if (d.before) count(withinGrace ? 'S4 grace-held entries' : 'S4 seq-held entries')
      if (d.after !== d.before) {
        violation(
          real,
          'S4',
          `${d.key}: page seq ${event.issueSeq} (last ${entry.lastAppliedSeq}, grace ${withinGrace}) changed the entry`
        )
      }
      return
    }
    entry.lastAppliedSeq = event.issueSeq
    // S3: a page of another team's scope changes no entry of the current one.
    // The team that asked for the page decides, since a shared session's key
    // cannot; a key only the other team's catalog lists is another scope too,
    // whoever asked (a page answered from the catalog of a team since left).
    const team = currentServerTeam(real)
    // A chat created here carries no team prefix; the current team's catalog
    // may list it (`RemoteListLocal`).
    const [fsmAgent, fsmChatId] = d.key.split('::') as [string, string]
    const listedHere = real.servers[team]
      .rows()
      .some(r => r.hostRef === fsmAgent && r.chatId === fsmChatId)
    const issuedTeam = real.issuedTeamBySeq.get(event.issueSeq)
    const otherScope =
      (issuedTeam !== undefined && issuedTeam !== team) ||
      (!d.key.includes(`::${teamPrefix(team)}`) &&
        !d.key.includes(`::${sharedPrefix()}`) &&
        !(listedHere && real.answeredHere.has(`${fsmAgent}:${fsmChatId}`)))
    if (d.after !== d.before && otherScope) {
      violation(real, 'S3', `${d.key}: a page of another scope changed it (now ${team})`)
    }
    if (!event.pendingApproval && (d.before?.pendingApproval || d.before?.catalogConnect)) {
      count('L7 descriptors cleared')
    }
    if (!event.pendingApproval && (d.after?.pendingApproval || d.after?.catalogConnect)) {
      violation(real, 'L7', `${d.key}: a page without approval left a descriptor`)
    }
    return
  }
  if (event.type === 'APPROVAL_DECIDED') {
    real.decided.push({ key: d.key, requestId: event.requestId })
    // S10: the only decider here is a completion; it decides the descriptor the
    // entry holds, a connect of a server whose completion is live.
    const held = connectOf(d.before)
    const ok =
      held !== null &&
      held.requestId === event.requestId &&
      (held.taskId === undefined || held.taskId === event.taskId) &&
      real.completions.some(c => c.server === held.server && d.at - c.at < OAUTH_BUFFER_TTL_MS)
    if (!ok) violation(real, 'S10', `${d.key}: decided ${event.requestId} without its descriptor`)
  }
  if (event.type === 'CHAT_DELETED') {
    real.fsmModel.delete(d.key)
    return
  }
  // A snapshot older than a local send is dropped as obsolete: it is no local life.
  const obsolete =
    event.type === 'SERVER_SNAPSHOT' &&
    event.snapshotEpoch != null &&
    d.before !== undefined &&
    event.snapshotEpoch < d.before.epoch
  if (event.type !== 'RESET' && !obsolete) entry.lastLocalAt = d.at
}

// ─── Invariants at rest ───────────────────────────────────────────────────────

type Row = { agent: string; chatId: string; at: number }

function visibleToModel(real: Real, agent: string) {
  return (real.agentNames as string[]).includes(agent) && !view(real).isHostAccessBlocked(agent)
}

function byActivity(a: Row, b: Row) {
  if (a.at !== b.at) return b.at - a.at
  if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1
  return a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : 0
}

/** L1 after a head nothing raced: first catalog page, filtered, plus local candidates. */
/**
 * This device's activity on a chat (E10): one the engine saw since it started,
 * or one the index kept from a local write. A hydration writes the catalog's
 * activity into the index, which is no activity of this device (E20).
 */
function localActivity(real: Real, key: string): number {
  const chosen = real.stampChoice.get(key)
  if (chosen !== undefined) return chosen
  // The engine's own stamp wins while it lives: the index stamps when the disk
  // write lands, which can be a command later than the message.
  const bump = real.bumps.get(key)
  if (bump !== undefined) return bump
  const entry = real.local.get(key)
  const indexed = entry && (entry.origin === 'local' || locallyWritten(real).has(key))
  return indexed ? entry.at : -Infinity
}

/**
 * Local activity stamped twice: the engine's stamp (E10) and a later one the
 * index wrote when the disk write landed after the clock moved. An index read
 * since (a facade, a restart) folds the later one in; until then the engine's
 * holds. Either is this device's activity: L1 takes the one the view shows and
 * judges the row's activity and place with it. The later stamp, or undefined.
 */
function laterIndexStamp(real: Real, key: string): number | undefined {
  const bump = real.bumps.get(key)
  const entry = real.local.get(key)
  return bump !== undefined &&
    entry !== undefined &&
    entry.at > bump &&
    (entry.origin === 'local' || locallyWritten(real).has(key))
    ? entry.at
    : undefined
}

/**
 * For each chat stamped twice, the stamp the view shows: the index's when the
 * row's activity is the index's, else the engine's (also when no feed shows
 * the row: the later stamp would only keep it longer as a candidate).
 */
function chooseStamps(real: Real) {
  const v = view(real)
  const shown = new Map<string, string>()
  for (const s of v.chatList) {
    if (v.selectedAgent) shown.set(`${v.selectedAgent}:${s.id}`, s.updatedAt)
  }
  for (const s of v.latestChatSessions) shown.set(`${s.agentRef}:${s.id}`, s.updatedAt)
  real.stampChoice.clear()
  for (const [key, bump] of real.bumps) {
    const later = laterIndexStamp(real, key)
    if (later === undefined) continue
    const [agent, chatId] = key.split(':') as [string, string]
    const head = [...real.headRows.values()]
      .flat()
      .filter(r => r.hostRef === agent && r.chatId === chatId)
      .map(r => Number(r.lastActivityAt))
    const server = Math.max(-Infinity, ...head)
    const showsLater = shown.get(key) === new Date(Math.max(server, later)).toISOString()
    real.stampChoice.set(key, showsLater ? later : bump)
  }
}

/** Chats with a transcript write of this device (a send, a reply): E10 in the index. */
function locallyWritten(real: Real): Set<string> {
  return new Set(
    [
      ...real.clerum.chat.appendMessages.mock.calls,
      ...real.clerum.chat.upsertMessages.mock.calls,
    ].map(call => `${call[0] as string}:${call[1] as string}`)
  )
}

/**
 * Chats whose every transcript write was issued before the first create of
 * their entry: the store had no entry to clear the server mark on. A write
 * issued after the create must clear it, so it is not counted here.
 */
function writtenOnlyBeforeCreate(real: Real): Set<string> {
  const { chat } = real.clerum
  const keyOf = (call: unknown[]) => `${call[0] as string}:${call[1] as string}`
  const firstCreate = new Map<string, number>()
  chat.create.mock.calls.forEach((call, i) => {
    const k = keyOf(call)
    if (!firstCreate.has(k)) firstCreate.set(k, chat.create.mock.invocationCallOrder[i]!)
  })
  const lastWrite = new Map<string, number>()
  for (const fn of [chat.appendMessages, chat.upsertMessages]) {
    fn.mock.calls.forEach((call, i) => {
      const k = keyOf(call)
      lastWrite.set(k, Math.max(lastWrite.get(k) ?? 0, fn.mock.invocationCallOrder[i]!))
    })
  }
  return new Set(
    [...lastWrite].filter(([k, at]) => at < (firstCreate.get(k) ?? -Infinity)).map(([k]) => k)
  )
}

function expectedFeed(real: Real, agent: string | null): Row[] {
  const at = (r: { agent: string; chatId: string }, serverAt: number) =>
    Math.max(serverAt, localActivity(real, `${r.agent}:${r.chatId}`))
  // The catalog as the head saw it: what it triggers afterwards (a decide that
  // moves a row) shows from the next head on.
  const page = (real.headRows.get(agent === null ? 'all' : `agent:${agent}`) ?? [])
    .filter(r => agent === null || r.hostRef === agent)
    .map(r => ({ agent: r.hostRef, chatId: r.chatId, at: Number(r.lastActivityAt) }))
    .sort(byActivity)
    .slice(0, CATALOG_PAGE_LIMIT)
    .map(r => ({ ...r, at: at(r, r.at) }))
  const inPage = new Set(page.map(r => `${r.agent}:${r.chatId}`))
  const headOrder = real.headOrder.get(agent === null ? 'all' : `agent:${agent}`) ?? 0
  // Local candidates: chats created here that the server never took a turn of
  // (by the model's own commands), or local activity within the grace.
  const keys = new Set([...real.local.keys(), ...real.bumps.keys()])
  const candidates: Row[] = []
  for (const k of keys) {
    const [chatAgent, chatId] = k.split(':') as [string, string]
    if ((agent !== null && chatAgent !== agent) || inPage.has(k)) continue
    const entry = real.local.get(k)
    const unsentKnown = entry?.unsent === true && real.known.has(k)
    const at = localActivity(real, k)
    if (
      unsentKnown ||
      // Activity stamped after the head left survives it (merge row 5).
      (real.bumpOrder.get(k) ?? 0) > headOrder ||
      now() - at < CATALOG_LAG_GRACE_MS
    ) {
      candidates.push({ agent: chatAgent, chatId, at: Number.isFinite(at) ? at : (entry?.at ?? 0) })
    }
  }
  return [...page, ...candidates]
    .filter(r => visibleToModel(real, r.agent) && !real.deleted.has(`${r.agent}:${r.chatId}`))
    .sort(byActivity)
}

function checkL1(
  real: Real,
  feeds: { all: boolean; agent: boolean } = { all: true, agent: true },
  activeAtHead: string | null = null
) {
  chooseStamps(real)
  try {
    judgeL1(real, feeds, activeAtHead)
  } finally {
    real.stampChoice.clear()
  }
}

function judgeL1(real: Real, feeds: { all: boolean; agent: boolean }, activeAtHead: string | null) {
  const v = view(real)
  const key = (r: { agent: string; chatId: string }) => `${r.agent}:${r.chatId}`
  // Either way is accepted for these local rows:
  // - local activity on a chat no feed held: it is dropped, and the chat shows
  //   from the next index read or head on (accepted out of scope);
  // - an unsent chat whose create lost its race is not announced, and shows
  //   from the next read of its index on (preexisting);
  // - a chat whose local writes were all issued before a hydration created its
  //   entry: the entry keeps the server mark until a later write, so a re-read
  //   index does not count those writes as local activity (accepted out of scope);
  // - a send past the grace that the outbox has not brought to the catalog
  //   yet: it shows again from the head after the catch-up. A rejoined task's
  //   end is not excused: its reply is a local write the index keeps, so the
  //   row holds its activity and place while the catalog still lists the task.
  const beforeCreate = writtenOnlyBeforeCreate(real)
  for (const k of real.outboxEndsTask.keys()) {
    if (now() - localActivity(real, k) >= CATALOG_LAG_GRACE_MS) {
      count('rejoined chats judged past the grace before the catch-up')
    }
  }
  const undetermined = new Set([
    ...real.unloadedActivity,
    ...[...real.outboxPending.keys()].filter(
      k => !real.outboxEndsTask.has(k) && now() - localActivity(real, k) >= CATALOG_LAG_GRACE_MS
    ),
    ...real.acceptedHere,
    ...real.marksLostEarlier,
    ...[...real.local.values()]
      .filter(
        l =>
          (l.unsent && !real.known.has(key(l))) ||
          (l.fromServer && beforeCreate.has(key(l)) && !real.bumps.has(key(l)))
      )
      .map(l => key(l)),
  ])
  // Listed by the catalog and still a candidate (not proven yet, or local
  // activity within the grace): its row may keep the server activity of a page
  // that brought it, which the model does not track. Only its place is left
  // out: whether it is listed is still compared (`sameMembers`).
  const placeUnknown = new Set(
    [...real.listedHere].filter(
      k => !real.catalogProven.has(k) || now() - localActivity(real, k) < CATALOG_LAG_GRACE_MS
    )
  )
  const label = (rows: Array<{ agent: string; chatId: string }>) =>
    rows
      .filter(r => !undetermined.has(key(r)) && !placeUnknown.has(key(r)))
      .map(key)
      .join(', ')
  // A feed the open table paged holds catalog rows past its head's page too:
  // L1 judges the head's page and candidates, L5 judges what paging brought.
  const pagedBeyondHead = (feedKey: string, expected: Row[]) => {
    if (!tableProbe.open || tableProbe.feed?.key !== feedKey) return () => true
    const head = new Set(expected.map(key))
    const catalog = new Set(
      real.servers[real.serverTeam].rows().map(r => `${r.hostRef}:${r.chatId}`)
    )
    return (r: { agent: string; chatId: string }) => head.has(key(r)) || !catalog.has(key(r))
  }
  const sameMembers = (
    what: string,
    actual: Array<{ agent: string; chatId: string }>,
    expected: Array<{ agent: string; chatId: string }>
  ) => {
    const listed = (rows: Array<{ agent: string; chatId: string }>) =>
      rows
        .map(key)
        .filter(k => placeUnknown.has(k) && !undetermined.has(k))
        .sort()
        .join(', ')
    expect(listed(actual), `${what}: listed local chats\n${trail(real)}`).toBe(listed(expected))
  }
  const all = v.latestChatSessions.map(s => ({ agent: s.agentRef, chatId: s.id }))
  if (feeds.all) {
    const expected = expectedFeed(real, null)
    const judged = all.filter(pagedBeyondHead('all', expected))
    const head = real.headRows.get('all') ?? []
    const model = expected
      .slice(0, 8)
      .map(r => {
        const row = head.find(h => h.hostRef === r.agent && h.chatId === r.chatId)
        const local = localActivity(real, key(r))
        return `${key(r)}@${r.at}(server ${row ? Number(row.lastActivityAt) : '-'}, local ${local})`
      })
      .join(' ')
    expect(label(judged), `L1 all\nmodel: ${model}\n${trail(real)}`).toBe(label(expected))
    sameMembers('L1 all', judged, expected)
  }
  const selected = v.selectedAgent
  if (selected && feeds.agent) {
    const active = v.activeChatId ? `${selected}:${v.activeChatId}` : null
    const expected = expectedFeed(real, selected)
    const actual = v.chatList
      .map(s => ({ agent: selected, chatId: s.id }))
      .filter(pagedBeyondHead(`agent:${selected}`, expected))
    // The open chat keeps its row out of chain, also when the head that merged
    // it auto-selected another one (an accepted gap).
    const withoutActive = (rows: Array<{ agent: string; chatId: string }>) =>
      rows.filter(r => key(r) !== active && key(r) !== activeAtHead)
    expect(label(withoutActive(actual)), `L1 agent:${selected}\n${trail(real)}`).toBe(
      label(withoutActive(expected))
    )
    sameMembers(`L1 agent:${selected}`, withoutActive(actual), withoutActive(expected))
  }
  // max(local, server) per row: opening a chat is not activity (E20), so it
  // never moves a row past what the catalog and the local index hold.
  for (const s of feeds.all ? v.latestChatSessions : []) {
    if (undetermined.has(`${s.agentRef}:${s.id}`) || placeUnknown.has(`${s.agentRef}:${s.id}`)) {
      continue
    }
    const row = real.headRows.get('all')?.find(r => r.hostRef === s.agentRef && r.chatId === s.id)
    if (!row) continue
    const local = localActivity(real, `${s.agentRef}:${s.id}`)
    const k = `${s.agentRef}:${s.id}`
    const parts = `server ${Number(row.lastActivityAt)} index ${real.local.get(k)?.at} written ${locallyWritten(real).has(k)} bump ${real.bumps.get(k)} now ${now()}`
    expect(s.updatedAt, `L1 activity of ${k} (${parts})\n${trail(real)}`).toBe(
      new Date(Math.max(Number(row.lastActivityAt), local)).toISOString()
    )
  }
}

/**
 * The local index as the real chat store holds it: its `updatedAt` is this
 * device's activity (a hydration writes the catalog's own activity, a local
 * append writes now), and an unsent chat created here is a local candidate.
 */
async function syncLocalIndex(real: Real) {
  const local: Real['local'] = new Map()
  for (const agent of [A, B, C]) {
    const index = await real.clerum.readIndex(agent)
    for (const chat of index.chats) {
      // A witness only: the model's own judgement never reads the mark.
      if (real.catalogProven.has(`${agent}:${chat.id}`) && chat.serverAcknowledged === true) {
        witness('proven mark on disk')
      }
      local.set(`${agent}:${chat.id}`, {
        agent,
        chatId: chat.id,
        at: Date.parse(chat.updatedAt),
        unsent:
          chat.origin === 'local' &&
          !real.acceptedHere.has(`${agent}:${chat.id}`) &&
          !real.catalogProven.has(`${agent}:${chat.id}`),
        origin: chat.origin,
        fromServer: chat.updatedAtFromServer === true,
        markOnDisk: chat.serverAcknowledged === true,
      })
    }
  }
  real.local = local
}

function checkAtRest(real: Real) {
  const v = view(real)
  const team = currentServerTeam(real)
  // This device's own index is per host, not per team (the fake reuses hosts
  // across teams): its rows are never another scope's catalog.
  const createdKeys = new Set(real.local.keys())
  const lists = [
    ...v.latestChatSessions.map(s => ({ agent: s.agentRef, chatId: s.id })),
    ...(v.selectedAgent ? v.chatList.map(s => ({ agent: v.selectedAgent!, chatId: s.id })) : []),
  ]
  for (const row of lists) {
    // S2: a chat deleted in storage never shows again.
    if (real.deleted.has(`${row.agent}:${row.chatId}`)) {
      violation(real, 'S2', `${row.agent}:${row.chatId} is visible after its delete resolved`)
    }
    // S1: access and scope of every visible row.
    if (!(real.agentNames as string[]).includes(row.agent)) {
      violation(real, 'S1', `${row.agent}:${row.chatId} is out of the agent list`)
    }
    if (v.isHostAccessBlocked(row.agent)) {
      violation(real, 'S1', `${row.agent}:${row.chatId} belongs to a held host`)
    }
    if (
      !createdKeys.has(`${row.agent}:${row.chatId}`) &&
      !row.chatId.startsWith(teamPrefix(team)) &&
      !row.chatId.startsWith(sharedPrefix())
    ) {
      violation(real, 'S1', `${row.agent}:${row.chatId} is from another team (now ${team})`)
    }
  }
  // L3-del: a deleted chat keeps no catalog badge and nothing a completion resumes.
  for (const chat of real.deleted) {
    witness('L3-del deleted chats judged')
    const key = chat.replace(':', '::')
    const entry = probe.fsm?.getState(key)
    if (entry?.source === 'catalog') {
      violation(real, 'L3-del', `${key}: a catalog entry outlived its delete`)
    }
    if (connectOf(entry)) violation(real, 'L3-del', `${key}: a connect outlived its delete`)
  }
  for (const [key, entry] of Object.entries(probe.fsm?.getSnapshot() ?? {})) {
    // S11
    const connect = entry.catalogConnect
    if (!connect) continue
    const underlying = entry.phase === 'offline' ? entry.offlineUnderlying : entry.phase
    if (
      underlying !== 'awaiting_approval' ||
      entry.pendingApproval !== undefined ||
      connect.taskId !== entry.activeTaskId
    ) {
      violation(real, 'S11', `${key}: catalogConnect on a ${String(underlying)} entry`)
    }
  }
  // L1 (E20): opening a chat writes no activity of its own into the index. A
  // session never written to locally keeps at most the catalog's activity.
  const written = locallyWritten(real)
  for (const [key, entry] of real.local) {
    if (entry.origin === 'local' || real.everActive.has(key) || written.has(key)) continue
    const row = serverRow(real, entry.agent, entry.chatId)
    if (row && entry.at > Number(row.lastActivityAt)) {
      violation(
        real,
        'L1',
        `${key}: the index holds activity ${entry.at} the catalog never had (${Number(row.lastActivityAt)})`
      )
    }
  }
  // L8 (buffer arm): every chat the completion buffer reached was decided.
  witness('L8 buffered targets judged', real.expectedDecides.length)
  for (const expected of real.expectedDecides) {
    if (!real.decided.some(d => d.key === expected.key && d.requestId === expected.requestId)) {
      violation(real, 'L8', `${expected.key} reached the completion buffer but was not decided`)
    }
  }
  // S7: no catalog page ever reaches an OS notification.
  const show = (real.clerum as unknown as { notifications: { show: ReturnType<typeof vi.fn> } })
    .notifications.show
  if (show.mock.calls.length > 0) violation(real, 'S7', 'an OS notification was shown')
  // K1: lists never use the host RPC listing.
  if (real.clerum.rpc.listSessions.mock.calls.length > 0) {
    violation(real, 'K1', 'rpc:listSessions was called')
  }
  checkTableAtRest(real)
  checkTR1(real)
}

/**
 * K5, as a tail leaves the renderer: at most one tail of a feed's current chain
 * in flight, a cursor answered once is not asked again, and a chain whose tail
 * failed asks no more until a head replaces it (or Retry, which the model does
 * not press).
 */
function trackTail(real: Real, query: CatalogSessionsQuery) {
  if (query.cursor === undefined) return null
  const feed = feedOf(query)
  const chainId = probe.feeds?.feedState(feed as never)?.tailInFlight?.chainId
  if (chainId === undefined) return null
  const sameChain = real.tails.filter(t => t.feed === feed && t.chainId === chainId)
  if (sameChain.some(t => t.state === 'pending')) {
    violation(real, 'K5', `${feed}: two tails of chain ${chainId} in flight`)
  }
  if (sameChain.some(t => t.state === 'ok' && t.cursor === query.cursor)) {
    violation(real, 'K5', `${feed}: cursor of chain ${chainId} asked again after its answer`)
  }
  if (sameChain.some(t => t.state === 'failed')) {
    violation(real, 'K5', `${feed}: a tail of chain ${chainId} after a failed one`)
  }
  const tail = { feed, chainId, cursor: query.cursor, state: 'pending' as const }
  real.tails.push(tail as Real['tails'][number])
  return real.tails[real.tails.length - 1]!
}

/** S8 and K6 on the presentation hook, and the table's auto-pagination, at rest. */
function checkTableAtRest(real: Real) {
  const v = view(real)
  const presentation = tableProbe.presentation
  const feed = tableProbe.feed
  // E1 at rest: a table whose sentinel is on screen has nothing left it can page.
  if (feed && !feed.loading && feed.rows.length < TABLE_ROWS && feed.canPaginate) {
    violation(real, 'L5', `${feed.key}: the sentinel is on screen and the feed can still page`)
  }
  // The table's own rows, as the lists' (S1, S2): L5 only finds the rows it
  // lacks, so a row that does not belong there is judged here.
  const team = currentServerTeam(real)
  for (const row of feed?.rows ?? []) {
    const key = `${row.agentRef}:${row.id}`
    if (tableProbe.filter !== null && row.agentRef !== tableProbe.filter) {
      violation(real, 'L5', `${feed!.key}: ${key} is outside the table's filter`)
    }
    if (real.deleted.has(key)) {
      violation(real, 'S2', `${key} is in the table after its delete resolved`)
    }
    if (!visibleToModel(real, row.agentRef)) {
      violation(real, 'S1', `${key} is in the table without access to its host`)
    }
    if (
      !real.local.has(key) &&
      !row.id.startsWith(teamPrefix(team)) &&
      !row.id.startsWith(sharedPrefix())
    ) {
      violation(real, 'S1', `${key} is in the table from another team (now ${team})`)
    }
  }
  if (presentation) {
    const labels = Object.values(presentation.sessionLabels).map(p => p.label)
    if (new Set(labels).size !== labels.length) violation(real, 'S8', 'two sessions share a label')
    const agentLabels = Object.values(presentation.agentLabels)
    if (new Set(agentLabels).size !== agentLabels.length) {
      violation(real, 'S8', 'two agents share a label')
    }
    const shown = [
      ...v.latestChatSessions,
      ...(v.selectedAgent ? v.chatList.map(chat => ({ ...chat, agentRef: v.selectedAgent! })) : []),
      ...(feed?.rows ?? []),
    ]
    for (const row of shown) {
      if (!presentation.sessionLabels[sessionPresentationKey(row.agentRef, row.id)]) {
        violation(real, 'S8', `${row.agentRef}:${row.id} is shown without a label`)
      }
    }
    for (const row of v.latestChatSessions) {
      const title = presentation.sessionLabels[sessionPresentationKey(row.agentRef, row.id)]?.title
      if (title !== undefined && title !== row.title) {
        violation(real, 'S8', `${row.agentRef}:${row.id} is titled "${title}", not as in \`all\``)
      }
    }
  }
  // K6: the allocator runs only when its inputs change.
  if (allocator.agents > tableProbe.agentInputs.size) {
    violation(
      real,
      'K6',
      `agent labels allocated ${allocator.agents}× for ${tableProbe.agentInputs.size} inputs`
    )
  }
  if (allocator.sessions > tableProbe.sessionInputs.size) {
    violation(
      real,
      'K6',
      `session labels allocated ${allocator.sessions}× for ${tableProbe.sessionInputs.size} inputs`
    )
  }
}

/**
 * L5 after a head nothing races: an open table holds the filtered catalog in
 * the catalog's order up to a screen of rows, or all of it, with no hole. Chats
 * this device knows locally may survive out of order, so they are not judged.
 */
function checkL5(real: Real) {
  const feed = tableProbe.feed
  if (!tableProbe.open || !feed || feed.loading || feed.failureRow !== null) return
  if (now() < real.retryUntil) return
  const filter = tableProbe.filter
  const shown = new Set(feed.rows.map(row => `${row.agentRef}:${row.id}`))
  const expected = real.servers[real.serverTeam]
    .rows()
    .filter(
      row =>
        (filter === null || row.hostRef === filter) &&
        visibleToModel(real, row.hostRef) &&
        !real.deleted.has(`${row.hostRef}:${row.chatId}`)
    )
    .sort(serverOrder)
    .map(row => `${row.hostRef}:${row.chatId}`)
  count('L5 checked')
  count('L5 rows', feed.rows.length)
  const missing = expected.filter(key => !shown.has(key))
  if (feed.rows.length < TABLE_ROWS && missing.length > 0) {
    violation(real, 'L5', `${feed.key}: ${missing.length} rows unreachable (first ${missing[0]})`)
    return
  }
  const firstMissing = expected.findIndex(key => !shown.has(key))
  if (firstMissing < 0) return
  const known = (key: string) => real.local.has(key) || real.everActive.has(key)
  const hole = expected.slice(firstMissing).find(key => shown.has(key) && !known(key))
  if (hole) violation(real, 'L5', `${feed.key}: ${expected[firstMissing]} missing above ${hole}`)
}

/** Hydrations of one chat so far (an open reads its transcript). */
function loadsOf(real: Real, key: string): number {
  return real.clerum.rpc.loadSessionMessages.mock.calls.filter(
    call => `${call[1] as string}:${call[2] as string}` === key
  ).length
}

/**
 * T-R1: while a rename waits for the server, every row of the chat in either
 * list shows its title. Out of scope: the row a hydration of the chat writes,
 * until the feed's next head after that hydration landed (an accepted gap).
 */
function checkTR1(real: Real) {
  const v = view(real)
  for (const key of real.pendingTitles.keys()) {
    const loads = loadsOf(real, key)
    if (loads > (real.loadsSeen.get(key) ?? 0)) real.hydratedAtRest.set(key, real.command)
    real.loadsSeen.set(key, loads)
  }
  const headSince = (feed: string, command: number) =>
    real.headsPublished.some(h => h.key === feed && h.command > command)
  for (const [key, title] of real.pendingTitles) {
    const [agent, chatId] = key.split(':') as [string, string]
    const hydrated = real.hydratedAtRest.get(key)
    const covered = (feed: string) => hydrated === undefined || headSince(feed, hydrated)
    const rows = [
      ...(covered('all')
        ? v.latestChatSessions.filter(s => s.agentRef === agent && s.id === chatId)
        : []),
      ...(v.selectedAgent === agent && covered(`agent:${agent}`)
        ? v.chatList.filter(s => s.id === chatId)
        : []),
    ]
    for (const row of rows) {
      witness('T-R1 rows checked')
      if (row.title !== title) {
        violation(real, 'T-R1', `${key} shows "${row.title}" while "${title}" is pending`)
      }
    }
  }
}

function trail(real: Real) {
  const v = view(real)
  const rows = v.latestChatSessions.map(r => `${r.agentRef}:${r.id}@${r.updatedAt}`).join(' ')
  return `commands so far: ${real.command}\nall: ${rows}\ntrace:\n${traceLines.join('\n')}`
}

function assertClean(real: Real) {
  if (real.violations.length > 0) {
    throw new Error(`${real.violations.join('\n')}\n${trail(real)}`)
  }
}

// ─── Commands ─────────────────────────────────────────────────────────────────

type Settle = 'rest' | 'raw' | 1 | 2
const settleArb = fc.constantFrom<Settle>('rest', 'rest', 'rest', 'raw', 1, 2)
type Model = Record<string, never>

/** One forced trigger (E6, E9, E13, E18, own terminal, terminal cursor): one head per feed. */
function grantForcedHead(real: Real) {
  for (const feed of ['all', `agent:${A}`, `agent:${B}`, `agent:${C}`]) {
    real.forcedCredits.set(feed, Math.min(2, (real.forcedCredits.get(feed) ?? 0) + 1))
  }
}

abstract class Step implements fc.AsyncCommand<Model, Real> {
  constructor(readonly after: Settle) {}
  /** A user selection (E3/E4/E9 via E4, E6's facade, E10, restart) may change the open chat. */
  selects = false
  /** Commands that may legitimately send a wake. */
  wakes = false
  /** Commands that may force a head past the cooldown. */
  forces = false
  check() {
    return true
  }
  abstract apply(real: Real): Promise<void>
  abstract label(): string
  async run(_model: Model, real: Real) {
    real.command += 1
    if (this.forces) grantForcedHead(real)
    const wasAtRest = real.atRest
    const active = { agent: view(real).selectedAgent, chat: view(real).activeChatId }
    const wakes = real.clerum.rpc.wakeHost.mock.calls.length
    const facades = probe.facadesSettled
    debug(`→ ${this.toString()}`)
    await this.apply(real)
    debug(`  applied ${this.label()}`)
    assertClean(real)
    if (this.after === 'rest') {
      await drain(real)
      real.atRest = true
      await syncLocalIndex(real)
      checkAtRest(real)
      // A facade's auto-select opens a chat and wakes its host (S6; an accepted gap).
      const facadeSettled = probe.facadesSettled !== facades
      if (wasAtRest && !this.selects && !facadeSettled) {
        // S6: only a user selection or a facade moves the open chat.
        const v = view(real)
        if (v.activeChatId !== active.chat && v.activeChatId !== null) {
          violation(real, 'S6', `${this.label()} opened ${v.activeChatId} (was ${active.chat})`)
        }
      }
      if (
        wasAtRest &&
        !this.wakes &&
        !facadeSettled &&
        real.clerum.rpc.wakeHost.mock.calls.length !== wakes
      ) {
        violation(real, 'K1', `${this.label()} sent a wake`)
      }
    } else {
      real.atRest = false
      if (this.after !== 'raw') await release(real, this.after)
    }
    assertClean(real)
  }
  toString() {
    return `${this.label()}·${this.after}`
  }
}

/**
 * Starts a user gesture and releases scheduled work until its promise settles:
 * a gesture may itself wait on a read the scheduler holds.
 */
async function gesture(real: Real, start: () => Promise<unknown>): Promise<boolean> {
  let done = false
  act(() => {
    void start()
      .catch(() => undefined)
      .finally(() => {
        done = true
      })
  })
  for (let round = 0; round < 60 && !done; round += 1) {
    await settle()
    await storeIdle()
    if (!done && real.scheduler.count() > 0) {
      await act(async () => {
        await real.scheduler.waitOne()
      })
    }
  }
  return done
}

/**
 * Starts a user gesture without releasing any scheduled work, so what the
 * reads before it asked stays in flight for the next step to race. Every
 * `chat:getIndex` issued while it runs answers at once, whoever asks for it,
 * not only the gesture's own: the race is over catalog pages, tombstone
 * listings and storage, not over index reads.
 */
async function heldGesture(real: Real, start: () => Promise<unknown>): Promise<boolean> {
  let done = false
  real.indexUnscheduled = true
  try {
    act(() => {
      void start()
        .catch(() => undefined)
        .finally(() => {
          done = true
        })
    })
    for (let round = 0; round < 10 && !done; round += 1) {
      await settle()
      await storeIdle()
    }
  } finally {
    real.indexUnscheduled = false
  }
  return done
}

/**
 * Heads of the mounted feeds leave past their cooldown (E11) and stay in
 * flight: they carry the catalog as it is now.
 */
async function headsInFlight(real: Real) {
  real.clock.offset += PAST_COOLDOWN_MS
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await settle()
}

function visibleChats(real: Real, agent: string): string[] {
  const v = view(real)
  return v.latestChatSessions.filter(s => s.agentRef === agent).map(s => s.id)
}

/** E3: open a session — from a list, or by deep link beyond what is loaded. */
class OpenSession extends Step {
  selects = true
  wakes = true
  /** Opening a chat of a held host releases it (E9). */
  forces = true
  constructor(
    readonly agent: Agent,
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `open(${this.agent}#${this.pick})`
  }
  async apply(real: Real) {
    const team = currentServerTeam(real)
    const ids = [
      ...visibleChats(real, this.agent),
      ...real.servers[team]
        .rows()
        .filter(r => r.hostRef === this.agent)
        .map(r => r.chatId),
    ]
    if (ids.length === 0) return
    const chatId = ids[this.pick % ids.length]!
    act(() => {
      view(real).handleSelectChatAgent(this.agent, { chatId })
    })
  }
}

/** E4 (explicit); on a held host it is the release of E9. */
class SelectAgent extends Step {
  selects = true
  wakes = true
  constructor(
    readonly agent: Agent,
    after: Settle
  ) {
    super(after)
  }
  forces = true
  label() {
    return `select(${this.agent})`
  }
  async apply(real: Real) {
    act(() => {
      view(real).handleSelectChatAgent(this.agent)
    })
  }
}

/**
 * E2: the All sessions filter; the table mounts the filter's feed and pages it.
 * From the chat route it opens the sessions tab first, a navigation that re-runs
 * the selection (E15), so it counts as a selection here.
 */
class SetFilter extends Step {
  selects = true
  wakes = true
  constructor(
    readonly agent: Agent | null,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `filter(${this.agent})`
  }
  async apply(real: Real) {
    act(() => {
      view(real).setSessionsFilter(this.agent)
    })
  }
}

/** E6. */
class TeamSwitch extends Step {
  selects = true
  wakes = true
  forces = true
  label() {
    return 'teamSwitch'
  }
  async apply(real: Real) {
    await switchTeam(real)
  }
}

async function switchTeam(real: Real) {
  const target: Team = currentServerTeam(real) === 'team-1' ? 'team-2' : 'team-1'
  // A new scope rebuilds the feeds from the index: live activity is not carried over.
  real.bumps.clear()
  real.bumpOrder.clear()
  real.known.clear()
  forgetLostMarksOfScope(real)
  real.unloadedActivity.clear()
  // A new scope drops every hold: that release (E9) forces its own heads.
  if ([A, B, C].some(agent => view(real).isHostAccessBlocked(agent))) grantForcedHead(real)
  const done = await gesture(real, () => view(real).handleEnsureTeamContext({ teamId: target }))
  if (!done) throw new Error('the team switch did not finish')
}

/** E8: a rename answered with a revoked host holds it. */
class Hold extends Step {
  selects = true
  constructor(
    readonly agent: Agent,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `hold(${this.agent})`
  }
  async apply(real: Real) {
    await holdHost(real, this.agent, gesture)
  }
}

/**
 * E8 through a rename the host answers as revoked. `run` drives the gesture:
 * `gesture` releases scheduled work until it settles, `heldGesture` leaves
 * every scheduled read in flight.
 */
async function holdHost(
  real: Real,
  agent: Agent,
  run: (real: Real, start: () => Promise<unknown>) => Promise<boolean>
) {
  real.clerum.rpc.renameSession.mockRejectedValueOnce(real.failures.revoked)
  // The held rename replaces a pending rename of the same chat, if any.
  real.pendingTitles.delete(`${agent}:held`)
  // A millisecond on each side, so a page's issue time says on which side of the hold it left.
  real.clock.offset += 1
  const wasHeld = view(real).isHostAccessBlocked(agent)
  await run(real, () => view(real).handleRenameChatForAgent(agent, `${agent}-x`, 'held'))
  if (!wasHeld && view(real).isHostAccessBlocked(agent)) real.holdAt.set(agent, now())
  real.clock.offset += 1
}

/** E12: a rename the host accepts. */
class Rename extends Step {
  constructor(
    readonly agent: Agent,
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `rename(${this.agent}#${this.pick})`
  }
  async apply(real: Real) {
    const ids = visibleChats(real, this.agent)
    if (ids.length === 0) return
    real.nextId += 1
    const chatId = ids[this.pick % ids.length]!
    const title = `renamed ${real.nextId}`
    // A later rename of the chat replaces the pending one, and this one settles.
    real.pendingTitles.delete(`${this.agent}:${chatId}`)
    await gesture(real, () => view(real).handleRenameChatForAgent(this.agent, chatId, title))
  }
}

/** E12 left pending: the host never answers the PATCH. */
class RenamePending extends Step {
  constructor(
    readonly agent: Agent,
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `renamePending(${this.agent}#${this.pick})`
  }
  async apply(real: Real) {
    const ids = visibleChats(real, this.agent)
    if (ids.length === 0) return
    real.nextId += 1
    const chatId = ids[this.pick % ids.length]!
    const key = `${this.agent}:${chatId}`
    const title = `pending ${real.nextId}`
    real.retainedTitles.add(title)
    const { renameSession } = real.clerum.rpc
    const sentBefore = renameSession.mock.calls.length
    act(() => {
      void view(real)
        .handleRenameChatForAgent(this.agent, chatId, title)
        .catch(() => undefined)
    })
    await until(real, () =>
      renameSession.mock.calls.slice(sentBefore).some(call => call[3] === title)
    )
    if (renameSession.mock.calls.slice(sentBefore).some(call => call[3] === title)) {
      real.pendingTitles.set(key, title)
      // A hydration of the chat may still be landing: its row is judged from
      // the feed's next head after this rest on.
      if (loadsOf(real, key) > 0) real.hydratedAtRest.set(key, real.command)
      real.loadsSeen.set(key, loadsOf(real, key))
      witness('renamePending')
    }
  }
}

/** E10: a chat created on this device (a local candidate). */
class CreateChat extends Step {
  selects = true
  wakes = true
  label() {
    return 'createChat'
  }
  async apply(real: Real) {
    const agent = view(real).selectedAgent
    if (!agent) return
    real.clock.offset += 1_000
    await gesture(real, () => view(real).handleCreateChat())
  }
}

/** A chat created here and opened, or null when the gesture did not open one. */
async function createLocalChat(real: Real, agent: string): Promise<string | null> {
  const before = view(real).activeChatId
  const done = await gesture(real, () => view(real).handleCreateChat())
  const chatId = view(real).activeChatId
  if (!done || !chatId || chatId === before || view(real).selectedAgent !== agent) return null
  return chatId
}

/** Runs scheduled work until `ready` holds (or gives up after the gesture budget). */
async function until(real: Real, ready: () => boolean | Promise<boolean>) {
  for (let round = 0; round < 60 && !(await ready()); round += 1) {
    await settle()
    await storeIdle()
    if (real.scheduler.count() > 0) {
      await act(async () => {
        await real.scheduler.waitOne()
      })
    }
  }
}

/**
 * E10 with its first send: a new chat, then a send the Host accepts (and ends),
 * a send that fails on the way (the turn is kept), one the server refuses
 * (the turn is withdrawn), or one answered at once without a task. The acks
 * come from mcp-host's own admission.
 */
class SendFirst extends Step {
  selects = true
  wakes = true
  constructor(
    readonly outcome: 'accepted' | 'failed' | 'rejected' | 'answered',
    after: Settle
  ) {
    super(after)
    // The terminal of an own task forces a head (E18).
    this.forces = outcome === 'accepted'
  }
  label() {
    return `sendFirst(${this.outcome})`
  }
  async apply(real: Real) {
    const agent = view(real).selectedAgent
    if (!agent) return
    real.clock.offset += 1_000
    const chatId = await createLocalChat(real, agent)
    if (!chatId) return
    const key = `${agent}:${chatId}`
    real.sentFirstHere.add(key)
    real.nextId += 1
    const taskId = `task-local-${real.nextId}`
    const { invokeHostMessage } = real.clerum.rpc
    if (this.outcome === 'failed')
      invokeHostMessage.mockRejectedValueOnce(new Error('network down'))
    else if (this.outcome === 'rejected') {
      invokeHostMessage.mockRejectedValueOnce(real.failures.sendRefused)
    } else if (this.outcome === 'answered') {
      // Answered at once, with no task: nothing stored says the server took
      // it, and this fake catalog never lists a chat created here.
      invokeHostMessage.mockImplementationOnce(
        async (_host: string, request: Record<string, unknown>) =>
          hostAdmissionAck(
            request,
            [],
            { success: true, response: 'An answer without a task' },
            { async: false }
          )
      )
    } else {
      invokeHostMessage.mockImplementationOnce(
        async (_host: string, request: Record<string, unknown>) =>
          hostAdmissionAck(
            request,
            [],
            { success: true, taskId, status: 'pending' },
            { async: true }
          )
      )
    }
    witness(`sendFirst ${this.outcome}`)
    const sentBefore = invokeHostMessage.mock.calls.length
    let sending: Promise<void> = Promise.resolve()
    act(() => {
      sending = view(real)
        .handleSendAgentMessage('hello')
        .catch(() => undefined)
    })
    if (this.outcome === 'answered') {
      await until(real, () => invokeHostMessage.mock.calls.length > sentBefore)
      if (invokeHostMessage.mock.calls.length > sentBefore) real.answeredHere.add(key)
    }
    if (this.outcome === 'accepted') {
      // The host took the turn once it got the send: the store keeps its task id.
      await until(real, () => invokeHostMessage.mock.calls.length > sentBefore)
      if (invokeHostMessage.mock.calls.length > sentBefore) real.acceptedHere.add(key)
      await until(real, () => real.clerum.hasProgressHandler(taskId))
      if (real.clerum.hasProgressHandler(taskId)) {
        await act(async () => {
          real.clerum.emitTaskProgress(taskId, { type: 'open', taskId, hostRef: agent })
          real.clerum.emitTaskProgress(taskId, {
            type: 'terminal',
            data: { taskId, status: 'completed' },
          })
        })
      }
    }
    let settled = false
    void sending.finally(() => {
      settled = true
    })
    await until(real, () => settled)
  }
}

/** E11. */
class Focus extends Step {
  label() {
    return 'focus'
  }
  async apply() {
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
  }
}

/** E13: the access list loses or regains agent C. */
class AgentsChange extends Step {
  selects = true
  forces = true
  label() {
    return 'agentsChange(C)'
  }
  async apply(real: Real) {
    real.agentNames = real.agentNames.includes(C)
      ? real.agentNames.filter(a => a !== C)
      : [...real.agentNames, C]
    await gesture(real, () => view(real).handleRefreshWorkspaceData('agents'))
  }
}

/** E14: Retry on the open chat. */
class RetryWake extends Step {
  wakes = true
  label() {
    return 'retryWake'
  }
  async apply(real: Real) {
    if (!view(real).activeChatId) return
    act(() => {
      void view(real).handleRetryActiveChatWake()
    })
  }
}

/** Remote activity: a session moves up on the server (another device). */
class RemoteActivity extends Step {
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `remoteActivity(#${this.pick})`
  }
  async apply(real: Real) {
    const server = real.servers[currentServerTeam(real)]
    const rows = server.rows()
    if (rows.length === 0) return
    real.clock.offset += 1_000
    const target = rows[this.pick % rows.length]!
    replaceRow(real, target, { ...target, lastActivityAt: now() })
  }
}

/** A new session on the server, recent or older than what is loaded (late ingest). */
class RemoteNewSession extends Step {
  constructor(
    readonly agent: Agent,
    readonly old: boolean,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `remoteNew(${this.agent}${this.old ? ',old' : ''})`
  }
  async apply(real: Real) {
    const team = currentServerTeam(real)
    real.nextId += 1
    real.clock.offset += 1_000
    const at = this.old ? now() - 30 * 24 * 60 * MINUTE - real.nextId : now()
    real.servers[team].addRows([dbRow(this.agent, `${teamPrefix(team)}n${real.nextId}`, at)])
  }
}

/**
 * The catalog of the current team lists, with messages, a chat created here
 * whose first send was answered at once: the server took it.
 */
class RemoteListLocal extends Step {
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `remoteListLocal(#${this.pick})`
  }
  async apply(real: Real) {
    const server = real.servers[currentServerTeam(real)]
    const listed = new Set(server.rows().map(r => `${r.hostRef}:${r.chatId}`))
    // The catalog never lists a key the user hid (control-api LIST_SQL).
    const hidden = new Set(Object.values(real.servers).flatMap(other => other.hiddenKeys()))
    const keys = [...real.answeredHere].filter(k => !listed.has(k) && !hidden.has(k))
    if (keys.length === 0) return
    const [agent, chatId] = keys[this.pick % keys.length]!.split(':') as [string, string]
    real.clock.offset += 1_000
    server.addRows([dbRow(agent, chatId, now(), { messageCount: 2 })])
    real.listedHere.add(`${agent}:${chatId}`)
    witness('remoteListLocal')
    // Deleted here before its hide landed: S2 keeps it out of every list.
    if (real.deleted.has(`${agent}:${chatId}`)) witness('deleted chat listed by the catalog')
  }
}

/** A scope change or a restart leaves only the disk: a lost mark is gone with the memory. */
function forgetLostMarksOfScope(real: Real) {
  for (const key of real.marksLost) real.marksLostEarlier.add(key)
  real.marksLost.clear()
}

/** Main answers the next acknowledgement mark without writing it. */
class MarkLost extends Step {
  label() {
    return 'markLost'
  }
  async apply(real: Real) {
    real.loseNextMark = true
  }
}

/**
 * One step of the sequence V36 exists for: a chat answered at once, its mark
 * lost by main, the catalog listing it with messages and a head that proves
 * it. What follows (hiding, the grace, facades, restarts) is left to the run.
 */
class ProveWithLostMark extends Step {
  selects = true
  wakes = true
  label() {
    return 'proveWithLostMark'
  }
  async apply(real: Real) {
    const before = new Set(real.answeredHere)
    await new SendFirst('answered', 'rest').apply(real)
    // The send's writes land before the clock moves, as `run` does at rest.
    await drain(real)
    const key = [...real.answeredHere].find(k => !before.has(k))
    if (!key) return
    const [agent, chatId] = key.split(':') as [string, string]
    // Away from k first: reconciling the open chat once the catalog lists it
    // would hydrate its server turn, and the disk would hold the mark anyway.
    real.clock.offset += 1_000
    await gesture(real, () => view(real).handleCreateChat())
    real.loseNextMark = true
    real.clock.offset += 1_000
    real.servers[currentServerTeam(real)].addRows([
      dbRow(agent, chatId, now(), { messageCount: 2 }),
    ])
    real.listedHere.add(key)
    await new SettledHead('rest').apply(real)
    // A mark that never left (the head did not prove it) is not lost.
    real.loseNextMark = false
  }
}

/**
 * The rest of that sequence: the newest proven chat hidden elsewhere, the
 * clock past the grace, a head without it, then its agent selected again so
 * its facade reads the index (which lacks the lost mark).
 */
class HideAndRevisit extends Step {
  selects = true
  wakes = true
  forces = true
  label() {
    return 'hideAndRevisit'
  }
  async apply(real: Real) {
    const key = [...real.catalogProven].pop()
    if (!key) return
    const [agent] = key.split(':') as [Agent, string]
    for (const team of ['team-1', 'team-2'] as const) {
      real.servers[team].hideWhere(r => `${r.hostRef}:${r.chatId}` === key)
    }
    real.clock.offset += CATALOG_LAG_GRACE_MS + 1_000
    await new SettledHead('rest').apply(real)
    const other: Agent = agent === A ? B : A
    await new SelectAgent(other, 'rest').apply(real)
    await drain(real)
    await new SelectAgent(agent, 'rest').apply(real)
    await drain(real)
  }
}

/** One of those chats is hidden on another device: no catalog lists it any more. */
class RemoteHideLocal extends Step {
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `remoteHideLocal(#${this.pick})`
  }
  async apply(real: Real) {
    const keys = [...real.answeredHere]
    if (keys.length === 0) return
    const key = keys[this.pick % keys.length]!
    for (const team of ['team-1', 'team-2'] as const) {
      real.servers[team].hideWhere(r => `${r.hostRef}:${r.chatId}` === key)
    }
  }
}

/** A session suspends on a connect (or a plain approval), or its approval is resolved elsewhere. */
class RemoteApproval extends Step {
  constructor(
    readonly pick: number,
    readonly kind: 'connectX' | 'connectY' | 'approval' | 'resolved',
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `remoteApproval(#${this.pick},${this.kind})`
  }
  async apply(real: Real) {
    const server = real.servers[currentServerTeam(real)]
    const rows = server.rows()
    if (rows.length === 0) return
    real.nextId += 1
    real.clock.offset += 1_000
    const target = rows[this.pick % rows.length]!
    const at = Number(target.lastActivityAt)
    const next =
      this.kind === 'resolved'
        ? dbRow(target.hostRef, target.chatId, at, { title: target.title })
        : suspendedHostRow(target.hostRef, target.chatId, at, {
            activeTaskId: `task-${real.nextId}`,
            ...(this.kind === 'approval'
              ? {}
              : {
                  pendingConnect: {
                    mcpServerName: this.kind === 'connectX' ? X : Y,
                    requestId: `req-${real.nextId}`,
                  },
                }),
          })
    replaceRow(real, target, next)
  }
}

/** E3 on a session the catalog shows suspended: the transcript brings a local descriptor. */
class OpenSuspended extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `openSuspended(#${this.pick})`
  }
  async apply(real: Real) {
    const suspended = real.servers[currentServerTeam(real)].rows().filter(r => r.pendingApproval)
    if (suspended.length === 0) return
    const row = suspended[this.pick % suspended.length]!
    act(() => {
      view(real).handleSelectChatAgent(row.hostRef, { chatId: row.chatId })
    })
  }
}

/** The open chat's approval is resolved on another device. */
class ResolveOpenRemotely extends Step {
  label() {
    return 'resolveOpenRemotely'
  }
  async apply(real: Real) {
    const v = view(real)
    if (!v.selectedAgent || !v.activeChatId) return
    const server = real.servers[currentServerTeam(real)]
    const rows = server.rows()
    const target = rows.find(r => r.hostRef === v.selectedAgent && r.chatId === v.activeChatId)
    if (!target?.pendingApproval) return
    replaceRow(
      real,
      target,
      dbRow(target.hostRef, target.chatId, Number(target.lastActivityAt), { title: target.title })
    )
  }
}

/** E24: the OAuth deep link of an MCP server comes back. */
class OauthCompleted extends Step {
  constructor(
    readonly server: string,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `oauthCompleted(${this.server})`
  }
  async apply(real: Real) {
    const targets = Object.entries(probe.fsm?.getSnapshot() ?? {}).flatMap(([key, entry]) => {
      const waits = connectOf(entry)
      return waits?.server === this.server ? [{ key, requestId: waits.requestId }] : []
    })
    real.completions.push({ server: this.server, at: now(), buffered: targets.length === 0 })
    witness('L8 immediate targets', targets.length)
    const loads = real.clerum.rpc.loadSessionMessages.mock.calls.length
    const wakes = real.clerum.rpc.wakeHost.mock.calls.length
    const approvesBefore = real.approves.length
    // Reads still in flight from an unsettled command are not the completion's.
    real.k7 = { loads, wakes, checked: !real.atRest }
    act(() => {
      real.handle.emitMcpOauthCompleted({ mcpServerName: this.server })
    })
    await drain(real)
    // K7 bounds the immediate arm; a buffered decide comes later, after other reads.
    const checkedByAnApprove = real.k7.checked || !real.atRest
    real.k7.checked = true
    // L8 (immediate arm): every target is decided with its own request.
    for (const target of targets) {
      if (!real.decided.some(d => d.key === target.key && d.requestId === target.requestId)) {
        violation(real, 'L8', `${target.key} (${target.requestId}) was not resumed`)
      }
    }
    if (real.approves.length > approvesBefore && !checkedByAnApprove) {
      violation(real, 'K7', 'no approve observed the K7 counters')
    }
  }
}

/**
 * E5 on a chat the catalog shows suspended, with a head asked while the delete
 * is held: the page that answers it may land inside the delete (L3-del).
 */
class DeleteBadged extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `deleteBadged(#${this.pick})`
  }
  async apply(real: Real) {
    const suspended = new Set(
      real.servers[currentServerTeam(real)]
        .rows()
        .filter(row => row.pendingApproval)
        .map(row => `${row.hostRef}:${row.chatId}`)
    )
    const rows = view(real).latestChatSessions.filter(row =>
      suspended.has(`${row.agentRef}:${row.id}`)
    )
    if (rows.length === 0) return
    await deleteRow(real, rows[this.pick % rows.length]!, 'raw')
    await settle()
    real.clock.offset += PAST_COOLDOWN_MS
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    if (this.after === 'rest') await drain(real)
  }
}

/** E1: one page more for a mounted feed, the way the All sessions table asks. */
class LoadMore extends Step {
  constructor(
    readonly feed: 'all' | 'selected',
    readonly fault: 'none' | 'rejected' | 'stale' | 'long',
    after: Settle
  ) {
    super(after)
    this.forces = fault !== 'none'
  }
  label() {
    return `loadMore(${this.feed}${this.fault === 'none' ? '' : `,${this.fault}`})`
  }
  async apply(real: Real) {
    const selected = view(real).selectedAgent
    const key = this.feed === 'all' ? 'all' : selected ? (`agent:${selected}` as const) : null
    if (!key || !probe.feeds) return
    if (this.fault === 'rejected') real.rejectNextTail = true
    if (this.fault === 'stale') real.staleNextTail = true
    if (this.fault === 'long') real.longNextCursor = true
    const tails = real.calls.filter(c => c.cursor !== undefined).length
    act(() => {
      probe.feeds!.loadMore(key)
    })
    await settle()
    // K3: one request per loadMore.
    if (real.calls.filter(c => c.cursor !== undefined).length - tails > 1) {
      violation(real, 'K3', `loadMore(${key}) sent more than one tail`)
    }
  }
}

class FailNextHead extends Step {
  label() {
    return 'failNextHead'
  }
  async apply(real: Real) {
    real.failNextHead = true
  }
}

/** The next tail meets a catalog outage: the chain keeps its cursor and pages no more. */
class FailNextTail extends Step {
  label() {
    return 'failNextTail'
  }
  async apply(real: Real) {
    real.failNextTail = true
  }
}

class RateLimitNext extends Step {
  label() {
    return 'rateLimitNext'
  }
  async apply(real: Real) {
    real.rateLimitNext = true
  }
}

/** E5: delete a chat the `all` list shows, through the confirmation's two steps. */
class DeleteChat extends Step {
  /** Deleting the open chat opens another one, or creates one. */
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `delete(#${this.pick})`
  }
  async apply(real: Real) {
    const rows = view(real).latestChatSessions
    if (rows.length === 0) return
    await deleteRow(real, rows[this.pick % rows.length]!, this.after)
  }
}

/** Deletes one row through the confirmation's two steps; left in flight unless at rest. */
async function deleteRow(real: Real, row: { agentRef: string; id: string }, after: Settle) {
  const start = async () => {
    const deletion = await view(real).captureChatDeleteFence(row.agentRef)
    return view(real).handleDeleteChatForAgent(row.agentRef, row.id, deletion)
  }
  if (after === 'rest') {
    await gesture(real, start)
    return
  }
  // Left in flight: the next commands land inside H7, H8 or H9.
  act(() => {
    void start().catch(() => undefined)
  })
}

/**
 * E5 on a chat created here that no server turn proved: its first
 * send failed, was withdrawn, or was answered and not listed yet. The delete
 * still sends its hide; the catalog takes a key it never listed, and the chat
 * never shows again (S2, L3).
 */
class DeleteLocalChat extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `deleteLocal(#${this.pick})`
  }
  async apply(real: Real) {
    const rows = view(real).latestChatSessions.filter(row => {
      const key = `${row.agentRef}:${row.id}`
      return (
        (real.sentFirstHere.has(key) || real.local.get(key)?.origin === 'local') &&
        !real.acceptedHere.has(key) &&
        !real.catalogProven.has(key) &&
        !real.deleted.has(key)
      )
    })
    if (rows.length === 0) return
    const row = rows[this.pick % rows.length]!
    real.deletedUnacknowledged.add(`${row.agentRef}:${row.id}`)
    witness('deleteLocal')
    await deleteRow(real, row, this.after)
  }
}

/**
 * The same unproved delete with the catalog behind: a chat answered at once
 * (the server has it, nothing stored says so) is deleted here while the hide
 * POST fails, and only then the catalog lists it. Its tombstone keeps it out of every list (S2)
 * until the retried hide lands (L3).
 */
class ListAfterLocalDelete extends Step {
  selects = true
  wakes = true
  forces = true
  label() {
    return 'listAfterLocalDelete'
  }
  async apply(real: Real) {
    const before = new Set(real.answeredHere)
    await new SendFirst('answered', 'rest').apply(real)
    await drain(real)
    const key = [...real.answeredHere].find(k => !before.has(k))
    if (!key) return
    const [agent, chatId] = key.split(':') as [string, string]
    real.deletedUnacknowledged.add(key)
    real.hideFault = 'server'
    await deleteRow(real, { agentRef: agent, id: chatId }, 'rest')
    await drain(real)
    if (!real.deleted.has(key)) return
    // The catalog never lists a key the user hid (control-api LIST_SQL).
    if (Object.values(real.servers).some(server => server.hiddenKeys().includes(key))) return
    real.clock.offset += 1_000
    real.servers[currentServerTeam(real)].addRows([
      dbRow(agent, chatId, now(), { messageCount: 2 }),
    ])
    real.listedHere.add(key)
    witness('deleted chat listed by the catalog')
    await new SettledHead('rest').apply(real)
  }
}

// ─── Compound races ───────────────────────────────────────────────────────────
// Each one lays out the events of a hole in a fixed order and leaves every
// scheduled read in flight: the scheduler still picks which answers first.

/**
 * Heads of two feeds overlap across a catalog change: the mounted feeds' heads
 * leave with the catalog as it is, a session of another
 * agent changes its approval, and selecting that agent sends its feed's head
 * with the change. Either may answer first; the older page must not undo the
 * newer one (S4 per dispatch, S3 per publication).
 */
class OverlappingHeads extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `overlappingHeads(#${this.pick})`
  }
  async apply(real: Real) {
    const selected = view(real).selectedAgent
    const firstPage = real.servers[currentServerTeam(real)]
      .rows()
      .sort(serverOrder)
      .slice(0, CATALOG_PAGE_LIMIT)
      .filter(r => r.hostRef !== selected && visibleToModel(real, r.hostRef))
    if (firstPage.length === 0) return
    const target = firstPage[this.pick % firstPage.length]!
    await headsInFlight(real)
    real.nextId += 1
    real.clock.offset += 1_000
    const at = Number(target.lastActivityAt)
    replaceRow(
      real,
      target,
      target.pendingApproval
        ? dbRow(target.hostRef, target.chatId, at, { title: target.title })
        : suspendedHostRow(target.hostRef, target.chatId, at, {
            activeTaskId: `task-${real.nextId}`,
            pendingConnect: { mcpServerName: X, requestId: `req-${real.nextId}` },
          })
    )
    act(() => {
      view(real).handleSelectChatAgent(target.hostRef)
    })
    await settle()
    count('overlapping heads')
  }
}

/**
 * A hold and its release inside a head's flight: a head leaves, its host is
 * held and released before it answers. The page left under the host's previous epoch,
 * so none of its rows of that host may publish (S1).
 */
class HoldAcrossHead extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly agent: Agent,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `holdAcrossHead(${this.agent})`
  }
  async apply(real: Real) {
    if (!visibleToModel(real, this.agent)) return
    await headsInFlight(real)
    await holdHost(real, this.agent, heldGesture)
    if (!view(real).isHostAccessBlocked(this.agent)) return
    act(() => {
      view(real).handleSelectChatAgent(this.agent)
    })
    await settle()
    count('hold across head')
  }
}

/**
 * Starts the delete of a chat `all` shows and leaves it at H7: the call has
 * reached `chat:delete`, which the scheduler holds. Picks among the chats
 * `prefer` accepts when there is one. Returns the chat.
 */
async function deleteInFlight(
  real: Real,
  pick: number,
  prefer: (chatId: string) => boolean = () => true
) {
  const deletable = view(real).latestChatSessions.filter(
    row => !view(real).isHostAccessBlocked(row.agentRef)
  )
  const preferred = deletable.filter(row => prefer(row.id))
  const rows = preferred.length > 0 ? preferred : deletable
  if (rows.length === 0) return null
  const row = rows[pick % rows.length]!
  const deletes = real.clerum.chat.delete.mock.calls.length
  act(() => {
    void (async () => {
      const deletion = await view(real).captureChatDeleteFence(row.agentRef)
      return view(real).handleDeleteChatForAgent(row.agentRef, row.id, deletion)
    })().catch(() => undefined)
  })
  for (let round = 0; round < 10; round += 1) {
    if (real.clerum.chat.delete.mock.calls.length > deletes) return row
    await settle()
  }
  return null
}

/**
 * A delete at H7, its host held and released (E8, E9) before storage
 * answers; the release's forced head may publish the chat before or after.
 */
class DeleteAcrossHold extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `deleteAcrossHold(#${this.pick})`
  }
  async apply(real: Real) {
    const row = await deleteInFlight(real, this.pick)
    if (!row) return
    const agent = row.agentRef as Agent
    await holdHost(real, agent, heldGesture)
    if (!view(real).isHostAccessBlocked(agent)) return
    act(() => {
      view(real).handleSelectChatAgent(agent)
    })
    await settle()
    count('delete across hold')
  }
}

/**
 * A delete at H7 and a team switch of the same user; the new team's
 * tombstone listing and head race the save. A shared session is in the new
 * team's catalog too, so its head can bring it back.
 */
class DeleteAcrossTeamSwitch extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `deleteAcrossTeamSwitch(#${this.pick})`
  }
  async apply(real: Real) {
    // Only a session the new team's catalog lists too can come back through its head.
    const row = await deleteInFlight(real, this.pick, chatId => chatId.startsWith(sharedPrefix()))
    if (!row) return
    if (row.id.startsWith(sharedPrefix())) count('delete of a shared session across a switch')
    await switchTeam(real)
    count('delete across team switch')
  }
}

/**
 * E3 then E10: opens a session of the catalog (it hydrates into the index with
 * the server's activity) and sends on it, a write of the transcript
 * (`upsertMessages`); with its terminal, the reply too (`appendMessages`). This
 * is local activity over a hydrated entry.
 */
class SendOnCatalogChat extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly agent: Agent,
    readonly pick: number,
    readonly terminal: boolean,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `sendOnCatalogChat(${this.agent}#${this.pick}${this.terminal ? ',terminal' : ''})`
  }
  async apply(real: Real) {
    await sendOnCatalogChat(real, this.agent, this.pick, this.terminal)
  }
}

/**
 * E3 on a catalog session of `agent`: opening hydrates it into the index with
 * the server's activity. Returns the chat, or null when it did not open.
 */
async function openCatalogChat(real: Real, agent: Agent, pick: number) {
  const rows = real.servers[currentServerTeam(real)]
    .rows()
    .filter(r => r.hostRef === agent && !r.pendingApproval)
  if (rows.length === 0 || !visibleToModel(real, agent)) return null
  const chatId = rows[pick % rows.length]!.chatId
  act(() => {
    view(real).handleSelectChatAgent(agent, { chatId })
  })
  await drain(real)
  const v = view(real)
  return v.selectedAgent === agent && v.activeChatId === chatId ? chatId : null
}

/**
 * Opens a catalog session, sends on it and, with `terminal`, lands the reply.
 * False when nothing was sent (no such session, or the send was refused).
 */
async function sendOnCatalogChat(real: Real, agent: Agent, pick: number, terminal: boolean) {
  const chatId = await openCatalogChat(real, agent, pick)
  if (!chatId) return false
  real.nextId += 1
  const taskId = `send-r${runId}-${real.nextId}`
  real.clerum.rpc.invokeHostMessage.mockResolvedValueOnce({ taskId })
  real.clock.offset += 1_000
  const invoked = real.clerum.rpc.invokeHostMessage.mock.calls.length
  await gesture(real, () => view(real).handleSendAgentMessage(`message ${real.nextId}`))
  if (real.clerum.rpc.invokeHostMessage.mock.calls.length === invoked) return false
  count('send on a catalog chat')
  if (!terminal || !real.clerum.hasProgressHandler(taskId)) {
    await awaitOutbox(real, agent, chatId)
    return true
  }
  real.clerum.rpc.getTaskResult.mockResolvedValueOnce({ response: `reply ${real.nextId}` })
  real.clock.offset += 1_000
  // An own terminal forces heads (K3).
  grantForcedHead(real)
  act(() => {
    real.clerum.emitTaskProgress(taskId, { type: 'open', taskId, hostRef: agent })
    real.clerum.emitTaskProgress(taskId, {
      type: 'terminal',
      data: { taskId, status: 'completed' },
    })
  })
  await settle()
  count('terminal of a send')
  await awaitOutbox(real, agent, chatId)
  return true
}

/**
 * The session's last local write, as the index stamped it once on disk, waits
 * for the outbox: a later `OutboxCatchUp` (or the final head) brings it to the
 * catalog.
 */
async function awaitOutbox(real: Real, agent: string, chatId: string) {
  await storeIdle()
  const entry = (await real.clerum.readIndex(agent)).chats.find(c => c.id === chatId)
  if (entry) real.outboxPending.set(`${agent}:${chatId}`, Date.parse(entry.updatedAt))
}

/**
 * control-api's outbox catches up: each pending session's activity rises to
 * its local write, in every team's catalog that lists it. A session the
 * catalog no longer lists (hidden, deleted) has nothing to raise.
 */
function catchUpOutbox(real: Real, by: 'command' | 'finalHead') {
  // Only the command's catch-ups reach the hole: the final head's always run.
  // A send's write and a rejoined task's end are counted apart: either alone
  // must not stand for the other.
  if (by === 'command') {
    for (const key of real.outboxPending.keys()) {
      count(real.outboxEndsTask.has(key) ? 'outbox catch-ups (rejoin)' : 'outbox catch-ups (send)')
    }
  }
  for (const [key, at] of real.outboxPending) {
    const [agent, chatId] = key.split(':') as [string, string]
    const row = serverRow(real, agent, chatId)
    if (!row) continue
    const serverAt = Number(row.lastActivityAt)
    const ended = real.outboxEndsTask.get(key)
    if (ended !== undefined && row.activeTaskId === ended) {
      replaceRow(real, row, dbRow(agent, chatId, Math.max(serverAt, at), { title: row.title }))
    } else if (serverAt < at) {
      replaceRow(real, row, { ...row, lastActivityAt: at })
    }
  }
  real.outboxPending.clear()
  real.outboxEndsTask.clear()
}

class OutboxCatchUp extends Step {
  label() {
    return 'outboxCatchUp'
  }
  async apply(real: Real) {
    catchUpOutbox(real, 'command')
  }
}

/**
 * A task running on the server for a catalog session reaches this device:
 * opening the session rejoins its stream, and its terminal lands the reply
 * (`appendMessages`) with no send of this device before it. Local activity
 * over a hydrated entry, written only by the reply.
 */
class RejoinOnCatalogChat extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly agent: Agent,
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `rejoinOnCatalogChat(${this.agent}#${this.pick})`
  }
  async apply(real: Real) {
    await rejoinOnCatalogChat(real, this.agent, this.pick)
  }
}

/**
 * A send (with or without its terminal) the outbox has not brought to the
 * catalog, a head past the grace (the row waits for the catch-up), then the
 * catch-up and a head that shows the write again from the catalog (L1).
 */
class SendPastGraceThenCatchUp extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly agent: Agent,
    readonly pick: number,
    readonly terminal: boolean
  ) {
    super('rest')
  }
  label() {
    return `sendPastGraceThenCatchUp(${this.agent}#${this.pick}${this.terminal ? ',terminal' : ''})`
  }
  async apply(real: Real) {
    if (!(await sendOnCatalogChat(real, this.agent, this.pick, this.terminal))) return
    await drain(real)
    real.clock.offset += CATALOG_LAG_GRACE_MS + 1_000
    // Each head is a sub-step of its own: it judges only what it issued.
    real.command += 1
    await new SettledHead('rest').apply(real)
    catchUpOutbox(real, 'command')
    real.command += 1
    await new SettledHead('rest').apply(real)
  }
}

/**
 * A rejoined task's end, then a head past the grace before the outbox catches
 * up: the catalog still lists the task, and only the reply the index keeps
 * holds the row's activity (L1).
 */
class RejoinPastGrace extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly agent: Agent,
    readonly pick: number
  ) {
    super('rest')
  }
  label() {
    return `rejoinPastGrace(${this.agent}#${this.pick})`
  }
  async apply(real: Real) {
    if (!(await rejoinOnCatalogChat(real, this.agent, this.pick))) return
    await drain(real)
    real.clock.offset += CATALOG_LAG_GRACE_MS + 1_000
    // The head is a sub-step of its own: it judges only what it issued.
    real.command += 1
    await new SettledHead('rest').apply(real)
  }
}

/**
 * Marks a catalog session as running a task, opens it and lands the task's
 * terminal. False when nothing was written (no such session, or no stream).
 */
async function rejoinOnCatalogChat(real: Real, agent: Agent, pick: number) {
  const rows = real.servers[currentServerTeam(real)]
    .rows()
    .filter(r => r.hostRef === agent && !r.pendingApproval)
  if (rows.length === 0 || !visibleToModel(real, agent)) return false
  const target = rows[pick % rows.length]!
  real.nextId += 1
  const taskId = `live-r${runId}-${real.nextId}`
  const at = Number(target.lastActivityAt)
  replaceRow(
    real,
    target,
    dbRow(target.hostRef, target.chatId, at, {
      title: target.title,
      state: 'processing',
      activeTaskId: taskId,
    })
  )
  act(() => {
    view(real).handleSelectChatAgent(agent, { chatId: target.chatId })
  })
  await drain(real)
  const v = view(real)
  if (v.selectedAgent !== agent || v.activeChatId !== target.chatId) return false
  if (!real.clerum.hasProgressHandler(taskId)) return false
  real.clerum.rpc.getTaskResult.mockResolvedValueOnce({ response: `reply ${real.nextId}` })
  real.clock.offset += 1_000
  // An own terminal forces heads (K3).
  grantForcedHead(real)
  const appends = real.clerum.chat.appendMessages.mock.calls.length
  act(() => {
    real.clerum.emitTaskProgress(taskId, { type: 'open', taskId, hostRef: agent })
    real.clerum.emitTaskProgress(taskId, {
      type: 'terminal',
      data: { taskId, status: 'completed' },
    })
  })
  await settle()
  await storeIdle()
  if (real.clerum.chat.appendMessages.mock.calls.length === appends) return false
  // The task's end reaches the catalog in one outbox update, as a send's
  // activity does: idle, with the activity of the reply. Until the outbox
  // catches up, pages still list the session as running the task.
  const reply = (await real.clerum.readIndex(agent)).chats.find(c => c.id === target.chatId)
  const key = `${agent}:${target.chatId}`
  real.outboxPending.set(key, Math.max(at, reply ? Date.parse(reply.updatedAt) : at))
  real.outboxEndsTask.set(key, taskId)
  count('terminal of a rejoined task')
  return true
}

/**
 * A chat opened from the catalog (hydrated), the index read again (a
 * restart, or a team switch where the session is not the new team's), and a
 * head inside the grace. Opened only, its entry holds the server's activity
 * and the head decides; with a send (with or without its terminal) or the
 * terminal of a rejoined task, the write is local activity and the chat stays
 * a candidate (the write clears the entry's server mark).
 */
class HydratedAcrossReread extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly agent: Agent,
    readonly pick: number,
    readonly write: 'none' | 'send' | 'sendWithTerminal' | 'rejoin',
    readonly reread: 'restart' | 'teamSwitch'
  ) {
    super('rest')
  }
  label() {
    return `hydratedAcrossReread(${this.agent}#${this.pick},${this.write},${this.reread})`
  }
  async apply(real: Real) {
    const ready =
      this.write === 'none'
        ? await openCatalogChat(real, this.agent, this.pick)
        : this.write === 'rejoin'
          ? await rejoinOnCatalogChat(real, this.agent, this.pick)
          : await sendOnCatalogChat(real, this.agent, this.pick, this.write === 'sendWithTerminal')
    if (!ready) return
    await drain(real)
    // The restart's or the new scope's heads are forced triggers of their own (K3).
    grantForcedHead(real)
    // Each sub-step counts as a command of its own: both judge only the heads
    // their own command issued and published.
    real.command += 1
    if (this.reread === 'restart') await new Restart('rest').apply(real)
    else await switchTeam(real)
    real.command += 1
    await new SettledHead('rest').apply(real)
    count(`hydrated across reread (${this.write})`)
  }
}

/** Another device of the user hides a session: it leaves the catalog of every team. */
class HideElsewhere extends Step {
  constructor(
    readonly pick: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `hideElsewhere(#${this.pick})`
  }
  async apply(real: Real) {
    const rows = real.servers[currentServerTeam(real)].rows()
    if (rows.length === 0) return
    const row = rows[this.pick % rows.length]!
    for (const server of Object.values(real.servers)) {
      await server.hideSessions(HIDE_OWNER, HIDE_OWNER, [
        { agent: row.hostRef, chatId: row.chatId },
      ])
    }
    debug(`  hidden elsewhere ${row.hostRef}:${row.chatId}`)
    count('hidden elsewhere')
  }
}

/** The next hide POST fails: 429 (Retry-After), 5xx, or a 400 of the whole batch. */
class FailNextHide extends Step {
  constructor(
    readonly kind: 'rateLimit' | 'server' | 'badRequest',
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `failNextHide(${this.kind})`
  }
  async apply(real: Real) {
    real.hideFault = this.kind
  }
}

/**
 * A delete whose hide POST fails: 429 (Retry-After), 5xx, a 400 of the whole
 * batch, or a catalog whose hidden cap is full (`hidden_limit`, acknowledged as
 * rejected). The fault meets the POST the delete triggers, unless a window
 * already open holds it for a later one.
 */
class DeleteWithFailingHide extends DeleteChat {
  constructor(
    readonly kind: 'rateLimit' | 'server' | 'badRequest' | 'hiddenLimit',
    pick: number,
    after: Settle
  ) {
    super(pick, after)
  }
  label() {
    return `deleteWithFailingHide(${this.kind}#${this.pick})`
  }
  async apply(real: Real) {
    if (this.kind === 'hiddenLimit') {
      for (const server of Object.values(real.servers)) {
        server.setHiddenLimit(server.hiddenKeys().length)
      }
      real.hideCapFull = true
    } else real.hideFault = this.kind
    await super.apply(real)
  }
}

/**
 * A delete that meets a full hidden cap, then another delete: the cap was a
 * fault of the first POST, so the second hide is judged hidden (L3).
 */
class DeleteAfterCappedHide extends Step {
  selects = true
  wakes = true
  forces = true
  constructor(
    readonly first: number,
    readonly second: number
  ) {
    super('rest')
  }
  label() {
    return `deleteAfterCappedHide(#${this.first},#${this.second})`
  }
  async apply(real: Real) {
    await new DeleteWithFailingHide('hiddenLimit', this.first, 'rest').apply(real)
    await drain(real)
    await new DeleteChat(this.second, 'rest').apply(real)
  }
}

class AdvanceClock extends Step {
  constructor(
    readonly ms: number,
    after: Settle
  ) {
    super(after)
  }
  label() {
    return `advance(${this.ms / 1000}s)`
  }
  async apply(real: Real) {
    real.clock.offset += this.ms
  }
}

/** Unmount and boot again over the same stores (the index is re-read from disk). */
class Restart extends Step {
  selects = true
  forces = true
  label() {
    return 'restart'
  }
  async apply(real: Real) {
    await drain(real)
    real.app.unmount()
    await drain(real)
    real.fsmModel.clear()
    real.lastHeadSeq.clear()
    real.bumps.clear()
    real.bumpOrder.clear()
    real.known.clear()
    forgetLostMarksOfScope(real)
    real.unloadedActivity.clear()
    real.holdAt.clear()
    // The rename queue lives in the renderer: a new one starts empty.
    real.pendingTitles.clear()
    // The rate-limit window is renderer state: a new renderer does not know it.
    real.retryUntil = 0
    real.hideRetryUntil = 0
    real.completions = []
    real.expectedDecides = []
    // K6 counts per mounted renderer: a new one allocates its labels once again.
    resetTableProbe()
    real.app = renderAppController(useModelTable)
    for (let round = 0; round < 40; round += 1) {
      await drain(real)
      const v = view(real)
      // Booted once menu data loaded: its forced heads (E18) belong to the restart.
      const headed = real.calls.some(c => c.command === real.command && c.feed === 'all')
      if (v.isAuthenticated && !v.initialExperienceLoading && headed) break
    }
  }
}

/**
 * A head 31 s on, so local candidates within the grace still count: L1 on each
 * feed that published a head here (a back-off may keep one closed).
 */
class SettledHead extends Step {
  label() {
    return 'settledHead'
  }
  async apply(real: Real) {
    clearFaults(real)
    await drain(real)
    real.clock.offset += PAST_COOLDOWN_MS
    const activeAtHead = activeKey(real)
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await drain(real)
    real.atRest = true
    await syncLocalIndex(real)
    checkAtRest(real)
    assertClean(real)
    const headed = (key: string) =>
      real.headsPublished.some(h => h.key === key && h.command === real.command)
    const selected = view(real).selectedAgent
    const feeds = { all: headed('all'), agent: selected !== null && headed(`agent:${selected}`) }
    if (feeds.all) count('settledHead L1(all)')
    checkL1(real, feeds, activeAtHead)
  }
}

function activeKey(real: Real): string | null {
  const v = view(real)
  return v.selectedAgent && v.activeChatId ? `${v.selectedAgent}:${v.activeChatId}` : null
}

/** The hidden cap is a fault of one POST: the catalog has room again after it. */
function liftHideCap(real: Real) {
  real.hideCapFull = false
  for (const server of Object.values(real.servers)) server.setHiddenLimit(Number.POSITIVE_INFINITY)
}

function clearFaults(real: Real) {
  liftHideCap(real)
  real.failNextHead = false
  real.rateLimitNext = false
  real.rejectNextTail = false
  real.failNextTail = false
  real.staleNextTail = false
  real.longNextCursor = false
  real.hideFault = null
}

/** A head nothing races, then L1. */
class FinalHead extends Step {
  label() {
    return 'finalHead'
  }
  async apply(real: Real) {
    await finalHead(real)
  }
}

async function finalHead(real: Real) {
  clearFaults(real)
  // The outbox catches up in the end: no local write stays unjudged.
  catchUpOutbox(real, 'finalHead')
  await drain(real)
  // Every injected fault met its POST by now: no later failure is expected.
  hideTimers.faultFreeFrom = hideTimers.list.length
  real.clock.offset += PAST_EVERY_WINDOW_MS
  const activeAtHead = activeKey(real)
  // L3 holds from the triggers the run had and the timers a failed hide
  // armed: the ones the clock has passed fire as the wall time would have.
  await checkL3(real)
  assertClean(real)
  await fireDueHideTimers(real)
  await checkL3(real)
  assertClean(real)
  // Connectivity is back, after L3 is judged: no timer is left to `online`.
  act(() => {
    window.dispatchEvent(new Event('online'))
  })
  await drain(real)
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await drain(real)
  real.atRest = true
  await syncLocalIndex(real)
  checkAtRest(real)
  assertClean(real)
  checkL1(real, { all: true, agent: true }, activeAtHead)
  checkL5(real)
  await checkL3(real)
  assertClean(real)
  const v = view(real)
  count('finalHead')
  count('finalHead rows(all)', v.latestChatSessions.length)
  count('finalHead rows(agent)', v.chatList.length)
  count('tails', real.calls.filter(c => c.cursor !== undefined).length)
  count('heads', real.calls.filter(c => c.cursor === undefined).length)
  count('approves', real.approves.length)
  count('created', [...real.local.values()].filter(l => l.unsent).length)
  for (const key of real.catalogProven) {
    const entry = real.local.get(key)
    if (entry && !entry.unsent) witness('catalog-proven chats judged')
    if (entry && !entry.unsent && real.marksLost.has(key) && !entry.markOnDisk) {
      witness('catalog-proven chats judged with the mark lost')
    }
  }
  const hiddenNow = new Set(Object.values(real.servers).flatMap(server => server.hiddenKeys()))
  for (const key of real.deletedUnacknowledged) {
    if (!real.deleted.has(key)) continue
    witness('deleted unacknowledged chats judged')
    if (hiddenNow.has(key) && !real.answeredHere.has(key)) {
      witness('hides of chats the server never saw')
    }
  }
  witness(
    'L-F1 past grace',
    [...real.local.entries()].filter(
      ([k, l]) =>
        l.unsent && real.known.has(k) && now() - localActivity(real, k) >= CATALOG_LAG_GRACE_MS
    ).length
  )
  count('fsm entries', Object.keys(probe.fsm?.getSnapshot() ?? {}).length)
  count(
    'catalogConnect entries',
    Object.values(probe.fsm?.getSnapshot() ?? {}).filter(e => e.catalogConnect).length
  )
}

/** Fires the hide sync's timers the clock has passed, until none is due. */
async function fireDueHideTimers(real: Real) {
  for (let round = 0; round < 10; round += 1) {
    const due = hideTimers.list.filter(
      t => t.owner === hideTimers.owner && t.state === 'armed' && t.dueAt <= now()
    )
    if (due.length === 0) return
    act(() => {
      for (const timer of due) {
        timer.state = 'fired'
        hideTimers.clearTimer?.(timer.handle)
        timer.callback()
      }
    })
    count('hide timers fired', due.length)
    await drain(real)
  }
  throw new Error('the hide sync kept arming timers already due')
}

/**
 * L3: with the catalog reachable, every tombstone of the user is acknowledged,
 * or the hide sync holds a timer, armed by an injected fault, that sends it
 * again (a window or back-off the final head has not reached); every one the
 * catalog did not reject is hidden. A timer armed after the faults stopped
 * excuses nothing: a retry that failed again re-arms one every time.
 */
async function checkL3(real: Real) {
  const armed = hideTimers.list.some(
    (t, index) =>
      index < hideTimers.faultFreeFrom && t.owner === hideTimers.owner && t.state === 'armed'
  )
  const bound = real.clerum.boundIdentity()
  if (!bound) return
  const hidden = new Set(Object.values(real.servers).flatMap(server => server.hiddenKeys()))
  for (const agent of [A, B, C]) {
    const index = await real.clerum.readIndex(agent)
    for (const tombstone of index.deletedChatTombstones ?? []) {
      if (
        tombstone.authorityScope.environmentKey !== bound.environmentKey ||
        tombstone.authorityScope.userId !== bound.userId
      ) {
        continue
      }
      const key = `${agent}:${tombstone.chatId}`
      count('L3 tombstones')
      if (typeof tombstone.serverHiddenAt !== 'string') {
        if (armed) count('L3 tombstones waiting on a timer')
        else violation(real, 'L3', `${key} is neither acknowledged nor waiting on a timer`)
      } else if (tombstone.serverHideRejected === undefined && !hidden.has(key)) {
        violation(real, 'L3', `${key} is acknowledged but the catalog does not hide it`)
      }
    }
  }
}

const agentArb = fc.constantFrom<Agent>(A, B, C)
const pickArb = fc.nat({ max: 200 })

const commandArbs: Array<fc.Arbitrary<fc.AsyncCommand<Model, Real>>> = [
  ...[1, 2].map(() =>
    fc
      .tuple(agentArb, pickArb, settleArb)
      .map(([agent, pick, after]) => new OpenSession(agent, pick, after))
  ),
  fc.tuple(agentArb, settleArb).map(([agent, after]) => new SelectAgent(agent, after)),
  // The table pages `all` (up to three pages here): open it often, unfiltered most.
  ...[1, 2, 3].map(() =>
    fc
      .tuple(fc.constantFrom<Agent | null>(A, B, C, null, null), settleArb)
      .map(([agent, after]) => new SetFilter(agent, after))
  ),
  settleArb.map(after => new FailNextTail(after)),
  settleArb.map(after => new TeamSwitch(after)),
  fc.tuple(agentArb, settleArb).map(([agent, after]) => new Hold(agent, after)),
  fc
    .tuple(agentArb, pickArb, settleArb)
    .map(([agent, pick, after]) => new Rename(agent, pick, after)),
  ...[1, 2].map(() =>
    fc
      .tuple(agentArb, pickArb, settleArb)
      .map(([agent, pick, after]) => new RenamePending(agent, pick, after))
  ),
  settleArb.map(after => new CreateChat(after)),
  ...[1, 2].map(() =>
    fc
      .tuple(
        fc.constantFrom<'accepted' | 'failed' | 'rejected' | 'answered'>(
          'accepted',
          'failed',
          'rejected',
          'answered',
          'answered'
        ),
        settleArb
      )
      .map(([outcome, after]) => new SendFirst(outcome, after))
  ),
  ...[1, 2].map(() => settleArb.map(after => new Focus(after))),
  settleArb.map(after => new AgentsChange(after)),
  settleArb.map(after => new RetryWake(after)),
  fc.tuple(pickArb, settleArb).map(([pick, after]) => new RemoteActivity(pick, after)),
  fc
    .tuple(agentArb, fc.boolean(), settleArb)
    .map(([agent, old, after]) => new RemoteNewSession(agent, old, after)),
  ...[1, 2, 3].map(() =>
    fc.tuple(pickArb, settleArb).map(([pick, after]) => new RemoteListLocal(pick, after))
  ),
  fc.tuple(pickArb, settleArb).map(([pick, after]) => new RemoteHideLocal(pick, after)),
  ...[1, 2, 3].map(() =>
    fc
      .tuple(
        pickArb,
        fc.constantFrom<'connectX' | 'connectY' | 'approval' | 'resolved'>(
          'connectX',
          'connectY',
          'approval',
          'resolved'
        ),
        settleArb
      )
      .map(([pick, kind, after]) => new RemoteApproval(pick, kind, after))
  ),
  ...[1, 2].map(() =>
    fc
      .tuple(fc.constantFrom(X, X, Y), settleArb)
      .map(([server, after]) => new OauthCompleted(server, after))
  ),
  ...[1, 2, 3].map(() =>
    fc
      .tuple(
        fc.constantFrom<'all' | 'selected'>('all', 'all', 'selected'),
        fc.constantFrom<'none' | 'rejected' | 'stale' | 'long'>(
          'none',
          'none',
          'rejected',
          'stale',
          'long'
        ),
        settleArb
      )
      .map(([feed, fault, after]) => new LoadMore(feed, fault, after))
  ),
  ...[1, 2].map(() =>
    fc.tuple(pickArb, settleArb).map(([pick, after]) => new OpenSuspended(pick, after))
  ),
  settleArb.map(after => new ResolveOpenRemotely(after)),
  settleArb.map(after => new FailNextHead(after)),
  ...[1, 2, 3].map(() =>
    fc.tuple(pickArb, settleArb).map(([pick, after]) => new DeleteChat(pick, after))
  ),
  fc.tuple(pickArb, settleArb).map(([pick, after]) => new HideElsewhere(pick, after)),
  fc
    .tuple(
      fc.constantFrom<'rateLimit' | 'server' | 'badRequest'>('rateLimit', 'server', 'badRequest'),
      settleArb
    )
    .map(([kind, after]) => new FailNextHide(kind, after)),
  settleArb.map(after => new RateLimitNext(after)),
  ...[1, 2].map(() =>
    fc
      .tuple(fc.constantFrom(PAST_COOLDOWN_MS, CATALOG_LAG_GRACE_MS + 1_000), settleArb)
      .map(([ms, after]) => new AdvanceClock(ms, after))
  ),
  fc.constant(new Restart('rest')),
  fc.constant(new FinalHead('rest')),
  fc.constant(new SettledHead('rest')),
  fc.constant(new SettledHead('rest')),
]

/**
 * The races the commands above reach only by chance: overlapping
 * heads across a change, a hold and release with a head in flight, a delete
 * across a hold or a team switch, and local activity on hydrated chats. Kept
 * apart so the fixed seeds below replay the sequences they were kept for.
 */
const raceCommandArbs: Array<fc.Arbitrary<fc.AsyncCommand<Model, Real>>> = [
  ...commandArbs,
  ...[1, 2].map(() =>
    fc.tuple(pickArb, settleArb).map(([pick, after]) => new OverlappingHeads(pick, after))
  ),
  fc.tuple(agentArb, settleArb).map(([agent, after]) => new HoldAcrossHead(agent, after)),
  fc.tuple(pickArb, settleArb).map(([pick, after]) => new DeleteAcrossHold(pick, after)),
  // Weighted: only a shared session can come back, and only when the listing
  // read before the save, so the hole needs many tries.
  ...[1, 2].map(() =>
    fc.tuple(pickArb, settleArb).map(([pick, after]) => new DeleteAcrossTeamSwitch(pick, after))
  ),
  ...[1, 2].map(() =>
    fc
      .tuple(agentArb, pickArb, fc.boolean(), settleArb)
      .map(([agent, pick, terminal, after]) => new SendOnCatalogChat(agent, pick, terminal, after))
  ),
  fc
    .tuple(agentArb, pickArb, settleArb)
    .map(([agent, pick, after]) => new RejoinOnCatalogChat(agent, pick, after)),
  fc.constant(new OutboxCatchUp('rest')),
  ...[1, 2].map(() =>
    fc
      .tuple(
        fc.constantFrom<'rateLimit' | 'server' | 'badRequest' | 'hiddenLimit'>(
          'rateLimit',
          'server',
          'badRequest',
          'hiddenLimit'
        ),
        pickArb,
        settleArb
      )
      .map(([kind, pick, after]) => new DeleteWithFailingHide(kind, pick, after))
  ),
  fc.tuple(pickArb, pickArb).map(([first, second]) => new DeleteAfterCappedHide(first, second)),
  ...[1, 2].map(() =>
    fc.tuple(agentArb, pickArb).map(([agent, pick]) => new RejoinPastGrace(agent, pick))
  ),
  ...[1, 2].map(() =>
    fc
      .tuple(agentArb, pickArb, fc.boolean())
      .map(([agent, pick, terminal]) => new SendPastGraceThenCatchUp(agent, pick, terminal))
  ),
  // Weighted: it needs an opened catalog chat, which many runs do not have.
  ...[1, 2, 3].map(() =>
    fc
      .tuple(
        agentArb,
        pickArb,
        fc.constantFrom<'none' | 'send' | 'sendWithTerminal' | 'rejoin'>(
          'none',
          'send',
          'sendWithTerminal',
          'rejoin'
        ),
        fc.constantFrom<'restart' | 'teamSwitch'>('restart', 'teamSwitch')
      )
      .map(([agent, pick, write, reread]) => new HydratedAcrossReread(agent, pick, write, reread))
  ),
]

// ─── Setup ────────────────────────────────────────────────────────────────────

/**
 * What the renderer sees when main's query sanitizer refuses a cursor over
 * 2048 characters: the real `catalog:listSessions` handler, registered on a
 * fake `ipcMain`, wrapped as Electron wraps a rejected invoke.
 */
async function longCursorRejection(): Promise<Error> {
  const { registerIpcHandlers } = await import('../../../../../src/ipc')
  registerIpcHandlers(
    { listCatalogSessions: async () => ({ items: [] }) } as unknown as Parameters<
      typeof registerIpcHandlers
    >[0],
    async () => ({ sessionGeneration: 0, savedTokenLeft: false })
  )
  const handler = electron.handlers.get('catalog:listSessions')
  if (!handler) throw new Error('main registered no catalog:listSessions handler')
  try {
    await handler(
      { senderFrame: { url: 'file:///app/index.html' } },
      { query: { cursor: 'c'.repeat(2049) } }
    )
  } catch (error) {
    return wrapLikeElectronIpc('catalog:listSessions', error as Error)
  }
  throw new Error('main accepted a cursor over 2048 characters')
}

function feedOf(query: CatalogSessionsQuery) {
  return query.agent ? `agent:${query.agent}` : 'all'
}

/** Every fourth session waits on an approval: a connect of X or Y, or a plain one. */
function catalogRowsFor(team: Team, count: number, base: number): SessionCatalogDbRow[] {
  const agents: Agent[] = [A, B, C]
  return Array.from({ length: count }, (_, i) => {
    const agent = agents[(i * 7 + (team === 'team-1' ? 0 : 1)) % 3]!
    const chatId = `${teamPrefix(team)}s${i}`
    const at = base - (i + 1) * MINUTE - (i % 4) * 17
    if (i % 4 !== 1) return dbRow(agent, chatId, at)
    const kind = (i >> 2) % 3
    return suspendedHostRow(agent, chatId, at, {
      activeTaskId: `${chatId}-task`,
      ...(kind === 2
        ? {}
        : { pendingConnect: { mcpServerName: kind === 0 ? X : Y, requestId: `${chatId}-req` } }),
    })
  })
}

/** Sessions of hosts both teams grant: listed by both catalogs. */
function sharedRowsFor(count: number, base: number): SessionCatalogDbRow[] {
  const agents: Agent[] = [A, B, C]
  return Array.from({ length: count }, (_, i) =>
    dbRow(agents[i % 3]!, `${sharedPrefix()}s${i}`, base - (2 * i + 1) * (MINUTE / 2) - 7)
  )
}

function serialized() {
  let chain: Promise<unknown> = Promise.resolve()
  return <T,>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => undefined)
    return next
  }
}

async function transcriptFor(
  real: Real,
  agent: string,
  chatId: string
): Promise<SessionMessagesResult> {
  const row = serverRow(real, agent, chatId)
  if (!row) return serverSessionMessages(agent, chatId, { state: 'idle' })
  // One finished turn, at the catalog's activity: an opening hydrates it.
  const at = Number(row.lastActivityAt)
  const turns = [
    {
      number: 1,
      user_input: `question in ${chatId}`,
      response: `answer in ${chatId}`,
      started_at: new Date(at - MINUTE).toISOString(),
      completed_at: new Date(at).toISOString(),
    },
  ]
  if (row.state === 'processing' && row.activeTaskId && !row.pendingApproval) {
    // The task is still running: its turn has no answer yet.
    return serverSessionMessages(agent, chatId, {
      totalTurns: 1,
      turns: [{ number: 1, user_input: `question in ${chatId}`, started_at: turns[0]!.started_at }],
      state: 'processing',
      activeTaskId: row.activeTaskId,
    })
  }
  if (!row.pendingApproval || !row.activeTaskId) {
    return serverSessionMessages(agent, chatId, { state: 'idle', totalTurns: 1, turns })
  }
  const connect = row.pendingConnect as { mcpServerName: string; requestId: string } | null
  return serverSessionMessages(agent, chatId, {
    totalTurns: 1,
    turns,
    state: 'awaiting_approval',
    activeTaskId: row.activeTaskId,
    pendingApproval: connect
      ? {
          requestId: connect.requestId,
          displayName: `${connect.mcpServerName} tool`,
          reason: 'connect_required',
          mcpServerName: connect.mcpServerName,
        }
      : { requestId: pendingRequestOf(row)!, displayName: 'tool' },
  })
}

async function setup(
  scheduler: Scheduler,
  counts: { team1: number; team2: number; shared?: number; readAtIssue?: boolean },
  failures: Real['failures']
): Promise<Real> {
  runId += 1
  hideTimers.list = []
  hideTimers.faultFreeFrom = Number.POSITIVE_INFINITY
  probe.feeds = null
  probe.fsm = null
  // Only `Date` is faked (the store stamps with `new Date()`); timers stay real.
  // The clock moves only with the commands.
  vi.useFakeTimers({ toFake: ['Date'] })
  const frozenNow = Date.now()
  let offset = 0
  const clock = {
    get offset() {
      return offset
    },
    set offset(value: number) {
      offset = value
      vi.setSystemTime(frozenNow + offset)
    },
  }
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined)
  const { clerum, handle } = installAppControllerClerum({ agentNames: [A, B] })
  const servers: Record<Team, FakeCatalogServer> = {
    'team-1': clerum.catalogServer,
    'team-2': createFakeCatalogServer(),
  }
  servers['team-1'].setRows(catalogRowsFor('team-1', counts.team1, Date.now()))
  servers['team-2'].setRows(catalogRowsFor('team-2', counts.team2, Date.now()))
  for (const server of Object.values(servers)) {
    server.addRows(sharedRowsFor(counts.shared ?? 0, Date.now()))
  }
  clerum.chat.getIndex.mockImplementation((agentRef: string) => clerum.readIndex(agentRef))
  // Main's store is bound to the signed-in identity (env + user decide).
  clerum.bindAuthority({
    environmentKey: 'harness-environment',
    userId: 'user-1',
    teamId: 'team-1',
  })
  // A rename the model keeps pending is never answered by the host.
  const retainedTitles = new Set<string>()
  clerum.rpc.renameSession.mockImplementation(
    async (_hostRef: string, _agent: string, _chatId: string, title: string) => {
      if (retainedTitles.has(title)) await new Promise(() => undefined)
      return { title }
    }
  )
  // `MarkLost`: main answers the next mark without writing it (a failed write
  // it does not report). The model learns which chats that mark named.
  const markToDisk = clerum.chat.markServerAcknowledged.getMockImplementation() as (
    scope: unknown,
    marks: Array<{ agent: string; chatId: string }>
  ) => Promise<void>
  clerum.chat.markServerAcknowledged.mockImplementation(
    async (scope: unknown, marks: Array<{ agent: string; chatId: string }>) => {
      const keys = marks.map(mark => `${mark.agent}:${mark.chatId}`)
      if (real.loseNextMark) {
        real.loseNextMark = false
        for (const key of keys) real.marksLost.add(key)
        return
      }
      await markToDisk(scope, marks)
      for (const key of keys) {
        real.marksLost.delete(key)
        real.marksLostEarlier.delete(key)
      }
    }
  )
  trackStoreIo(clerum)
  const bridge = clerum as unknown as {
    notifications: { isSupported: ReturnType<typeof vi.fn> }
  }
  bridge.notifications.isSupported.mockImplementation(async () => true)

  const real = {
    clerum,
    handle,
    scheduler,
    clock,
    servers,
    serverTeam: 'team-1',
    agentNames: [A, B],
    local: new Map(),
    bumps: new Map(),
    everActive: new Set(),
    holdAt: new Map(),
    headsPublished: [],
    headRows: new Map(),
    headCalls: [],
    order: 0,
    headOrder: new Map(),
    bumpOrder: new Map(),
    known: new Set(),
    acceptedHere: new Set(),
    answeredHere: new Set(),
    catalogProven: new Set(),
    listedHere: new Set(),
    loseNextMark: false,
    marksLost: new Set(),
    marksLostEarlier: new Set(),
    pendingTitles: new Map(),
    retainedTitles,
    loadsSeen: new Map(),
    hydratedAtRest: new Map(),
    unloadedActivity: new Set(),
    nextId: 0,
    failNextHead: false,
    rateLimitNext: false,
    rejectNextTail: false,
    failNextTail: false,
    staleNextTail: false,
    longNextCursor: false,
    command: 0,
    forcedCredits: new Map(),
    atRest: false,
    calls: [],
    retryUntil: 0,
    lastHeadSeq: new Map(),
    approves: [],
    violations: [],
    tails: [],
    fsmModel: new Map(),
    completions: [],
    expectedDecides: [],
    decided: [],
    failures,
    k7: { loads: 0, wakes: 0, checked: true },
    deleted: new Set(),
    hideFault: null,
    hideRetryUntil: 0,
    hideCapFull: false,
    hideCapMet: false,
    hideLimitedKeys: new Set(),
    deletedUnacknowledged: new Set(),
    sentFirstHere: new Set(),
    hideSendsOf: new Map(),
    indexUnscheduled: false,
    outboxPending: new Map(),
    outboxEndsTask: new Map(),
    issuedTeamBySeq: new Map(),
    stampChoice: new Map(),
    readAtIssue: counts.readAtIssue ?? false,
    deleting: new Set(),
  } as unknown as Real

  const original = handle.refreshCatalog.getMockImplementation() as () => Promise<unknown>
  handle.refreshCatalog.mockImplementation(async () => {
    const catalog = (await original()) as Record<string, unknown>
    return { ...catalog, agentNames: [...real.agentNames], userAgentNames: [...real.agentNames] }
  })

  probe.onPublish = publication => {
    // S3: a page is published only into the scope of the team it was asked for.
    // Shared sessions are in both teams' catalogs, so only the team tells.
    const issuedTeam = real.issuedTeamBySeq.get(publication.issueSeq)
    if (issuedTeam !== undefined && issuedTeam !== currentServerTeam(real)) {
      violation(
        real,
        'S3',
        `${publication.key}: page ${publication.issueSeq} of ${issuedTeam} published under ${currentServerTeam(real)}`
      )
    }
    for (const item of publication.items) {
      const key = `${item.agent}:${item.chatId}`
      if (item.messageCount > 0 && real.answeredHere.has(key)) real.catalogProven.add(key)
    }
    // S1: a page that left before a hold brings no row of that host, even once released.
    for (const item of publication.items) {
      // S2: no page published after a delete resolved carries the chat.
      if (real.deleted.has(`${item.agent}:${item.chatId}`)) {
        violation(real, 'S2', `${item.agent}:${item.chatId} published after its delete resolved`)
      }
      // A publication is filtered with the authority of the moment it publishes.
      if (view(real).isHostAccessBlocked(item.agent)) {
        violation(real, 'S1', `${item.agent}:${item.chatId} published while its host is held`)
      }
      const heldAt = real.holdAt.get(item.agent)
      if (heldAt !== undefined && publication.issuedAt < heldAt) {
        violation(real, 'S1', `${item.agent}:${item.chatId} from a page issued before its hold`)
      }
    }
    if (publication.kind !== 'head') return
    real.headsPublished.push({ key: publication.key, command: real.command })
    // The catalog this head was answered from: the latest call whose page holds
    // every published item as published.
    const answered = [...real.headCalls]
      .reverse()
      .find(
        call =>
          call.feed === publication.key &&
          call.items !== undefined &&
          publication.items.every(item =>
            call.items!.some(
              sent =>
                sent.agent === item.agent &&
                sent.chatId === item.chatId &&
                sent.lastActivityAt === item.lastActivityAt
            )
          )
      )
    if (answered) {
      real.headRows.set(publication.key, answered.rows)
      real.headOrder.set(publication.key, answered.order)
    } else violation(real, 'S3', `${publication.key}: a published head no server call answered`)
    const last = real.lastHeadSeq.get(publication.key) ?? 0
    if (publication.issueSeq <= last) {
      violation(
        real,
        'S3',
        `${publication.key} published head ${publication.issueSeq} after ${last}`
      )
    }
    real.lastHeadSeq.set(publication.key, publication.issueSeq)
  }
  probe.onDispatch = d => onDispatch(real, d)
  probe.onReset = () => real.fsmModel.clear()
  probe.onLocalActivity = (agent, chatId, at) => {
    const key = `${agent}:${chatId}`
    const loaded = (['all', `agent:${agent}`] as const).some(feed =>
      probe.feeds?.visibleRows(feed).some(row => row.agent === agent && row.chatId === chatId)
    )
    // The feeds stamp only a chat they hold: activity on one they do not shows
    // from the next head or index read (accepted out of scope).
    if (!loaded) {
      real.unloadedActivity.add(key)
      debug(`  bump ${key} at=${at} (not loaded)`)
      return
    }
    real.bumps.set(key, Math.max(real.bumps.get(key) ?? -Infinity, at))
    real.bumpOrder.set(key, ++real.order)
    real.everActive.add(key)
    debug(`  bump ${key} at=${at}`)
  }
  probe.onLocalKnown = (agent, chatId) => {
    real.known.add(`${agent}:${chatId}`)
    debug(`  appendNewEntry ${agent}:${chatId} at=${now()}`)
  }

  const answer = (query: CatalogSessionsQuery, issuedTeam: Team) => {
    const at = now()
    const feed = feedOf(query)
    const cursor = query.cursor
    // K3: nothing inside a Retry-After window.
    if (at < real.retryUntil) violation(real, 'K3', `${feed} asked inside Retry-After`)
    if (cursor === undefined) {
      const last = [...real.calls].reverse().find(c => c.feed === feed && c.cursor === undefined)
      const credits = real.forcedCredits.get(feed) ?? 0
      if (!last || at - last.at >= HEAD_COOLDOWN_MS) {
        // Outside the cooldown: no credit needed.
      } else if (credits > 0) real.forcedCredits.set(feed, credits - 1)
      else {
        violation(
          real,
          'K3',
          `${feed}: two heads ${at - last.at} ms apart without a forced trigger`
        )
      }
    }
    real.calls.push({ feed, cursor, at, command: real.command })
    debug(`  catalog ${feed}${cursor ? ' tail' : ' head'} at=${at}`)
    const reject = (error: Error) => {
      const rejected = Promise.reject(error)
      rejected.catch(() => undefined)
      return rejected
    }
    if (real.rateLimitNext) {
      real.rateLimitNext = false
      return reject(failures.rateLimit)
    }
    if (cursor === undefined && real.failNextHead) {
      real.failNextHead = false
      return reject(failures.server)
    }
    if (cursor !== undefined && cursor.length > 2048) return reject(failures.longCursor)
    if (cursor !== undefined && real.rejectNextTail) {
      real.rejectNextTail = false
      return reject(failures.cursor)
    }
    if (cursor !== undefined && real.failNextTail) {
      real.failNextTail = false
      return reject(failures.server)
    }
    const server = real.servers[real.serverTeam]
    const headCall: Real['headCalls'][number] | null =
      cursor === undefined ? { order: ++real.order, feed, issuedTeam, rows: server.rows() } : null
    if (headCall) real.headCalls.push(headCall)
    const stale = cursor !== undefined && real.staleNextTail
    if (stale) {
      real.staleNextTail = false
      server.ignoreCursors(true)
    }
    const page = server.listSessions(query)
    if (stale) server.ignoreCursors(false)
    if (headCall) {
      void page.then(
        answered => {
          headCall.items = answered.items
        },
        () => undefined
      )
    }
    if (!real.longNextCursor) return page
    real.longNextCursor = false
    return page.then(p => (p.nextCursor ? { ...p, nextCursor: 'c'.repeat(2049) } : p))
  }
  const scheduledList = scheduler.scheduleFunction(function listSessions(
    query: CatalogSessionsQuery,
    issuedTeam: Team
  ) {
    return answer(query, issuedTeam)
  })
  // The renderer takes the request's sequence right before the IPC call, so
  // the current one is this request's `issueSeq`.
  const issue = () => {
    const issuedTeam = real.serverTeam
    real.issuedTeamBySeq.set(currentCatalogSequence(), issuedTeam)
    return issuedTeam
  }
  const once = serialized()
  const scheduledLoad = scheduler.scheduleFunction(function loadSessionMessages(
    _hostRef: string,
    agent: string,
    chatId: string
  ) {
    return once(() => transcriptFor(real, agent, chatId))
  })
  const scheduledIndex = scheduler.scheduleFunction(function getIndex(agentRef: string) {
    return clerum.readIndex(agentRef)
  })

  const storeTombstones = clerum.chat.listTombstones.getMockImplementation()!
  const scheduledTombstones = scheduler.scheduleFunction(function listTombstones() {
    return storeTombstones()
  })
  // Main's store serializes index writes, but `listTombstones` reads the index
  // view without that lock, so on disk a listing can land before or after a
  // delete it races. This queue forces the harmful order, the listing that
  // left before the delete reached storage reads without its tombstone; the
  // benign one (the listing sees it) is what `readAtIssue = false` runs.
  const storeOrder = serialized()
  const tombstonesAsSent = () => {
    const read = storeOrder(() => storeTombstones() as Promise<unknown>)
    const tracked = read.finally(() => storeIo.delete(tracked))
    tracked.catch(() => undefined)
    storeIo.add(tracked)
    return scheduler.schedule(read, 'listTombstones (as sent)')
  }

  // H7: the delete reaches storage when the scheduler says so, so reads that
  // race it (a release's head, a team switch's listing) can land before the
  // tombstone is saved.
  const storeDelete = clerum.chat.delete.getMockImplementation()!
  const scheduledDelete = (agentRef: string, chatId: string, fence: ChatDeleteFence) =>
    scheduler
      .schedule(Promise.resolve(), `deleteChat ${agentRef}:${chatId}`)
      .then(() =>
        real.readAtIssue
          ? storeOrder(() => storeDelete(agentRef, chatId, fence) as Promise<unknown>)
          : (storeDelete(agentRef, chatId, fence) as Promise<unknown>)
      )
  // H8, H9 and the unacknowledged listing. The catalog hides per user, so a
  // hide reaches the catalog of every team.
  const storeUnacked = clerum.chat.listUnackedTombstones.getMockImplementation()!
  const scheduledUnacked = scheduler.scheduleFunction(function listUnackedTombstones(
    scope: ChatAuthorityScope
  ) {
    return storeUnacked(scope) as Promise<unknown>
  })
  const storeAck = clerum.chat.ackTombstones.getMockImplementation()!
  const scheduledAck = scheduler.scheduleFunction(function ackTombstones(
    scope: ChatAuthorityScope,
    acks: ChatTombstoneAck[]
  ) {
    // S5: an ack is written only for the identity main is bound to.
    const bound = clerum.boundIdentity()
    if (!bound || bound.environmentKey !== scope.environmentKey || bound.userId !== scope.userId) {
      violation(real, 'S5', `an ack for ${scope.userId} while main is bound to ${bound?.userId}`)
    }
    count('acks', acks.length)
    count('acks rejected', acks.filter(ack => ack.rejectedCode !== undefined).length)
    return storeAck(scope, acks) as Promise<unknown>
  })
  const scheduledHide = scheduler.scheduleFunction(function hideSessions(
    scope: ChatAuthorityScope,
    items: unknown[]
  ) {
    for (const item of items) {
      const { agent, chatId } = item as { agent: string; chatId: string }
      const key = `${agent}:${chatId}`
      if (!real.deletedUnacknowledged.has(key)) continue
      const sends = (real.hideSendsOf.get(key) ?? 0) + 1
      real.hideSendsOf.set(key, sends)
      if (sends === 2) witness('unacknowledged hide sent again')
    }
    const fault = real.hideFault
    real.hideFault = null
    const server = real.servers[real.serverTeam]
    // K3 for hides: nothing inside the user's Retry-After window.
    if (now() < real.hideRetryUntil) violation(real, 'K3', 'a hide POST inside its Retry-After')
    if (fault !== null) {
      if (fault === 'rateLimit') {
        real.hideRetryUntil = Math.max(real.hideRetryUntil, now() + RETRY_AFTER_S * 1000)
      }
      server.failNextHides(
        fault === 'rateLimit'
          ? failures.hideRateLimit
          : fault === 'server'
            ? failures.hideServer
            : failures.hideBadRequest
      )
    }
    // L3: a `hidden_limit` is settled by its ack; resending it would meet the
    // same cap. Judged on the POST, whether or not the cap has lifted since.
    const keyOf = (item: unknown) => {
      const { agent, chatId } = item as { agent: string; chatId: string }
      return `${agent}:${chatId}`
    }
    for (const item of items) {
      if (real.hideLimitedKeys.has(keyOf(item))) {
        violation(
          real,
          'L3',
          `${keyOf(item)} was sent again after the catalog answered hidden_limit`
        )
      }
    }
    const capMetBefore = real.hideCapMet
    const answer = server.hideSessions(clerum.boundIdentity(), scope, items)
    const capUnmet = () => {
      if (real.hideCapFull) count('hides that left the cap unmet')
    }
    void answer.then(result => {
      if (result.status !== 'ok') {
        capUnmet()
        return
      }
      let limited = false
      for (const entry of result.rejected) {
        if (entry.code !== 'hidden_limit') continue
        limited = true
        real.hideLimitedKeys.add(keyOf(items[entry.index]))
      }
      // Only an answer that met the cap lifts it: a POST that failed, met
      // another identity or sent nothing leaves it for the next one.
      if (limited && real.hideCapFull) {
        liftHideCap(real)
        real.hideCapMet = true
      } else capUnmet()
    }, capUnmet)
    if (capMetBefore && fault === null) {
      void answer.then(
        result => {
          if (result.status === 'ok' && result.hidden > 0) count('hides judged after a capped one')
        },
        () => undefined
      )
    }
    count(fault ? `hide posts (${fault})` : 'hide posts')
    void answer.then(
      () => {
        for (const other of Object.values(real.servers)) {
          if (other === server) continue
          other.hideWhere(row => server.hiddenKeys().includes(`${row.hostRef}:${row.chatId}`))
        }
      },
      () => undefined
    )
    debug(`  hide ${items.length}${fault ? ` (${fault})` : ''} at=${now()}`)
    return answer
  })

  // The team the catalog answers for moves with the session's team.
  const switchSession = handle.switchTeam.getMockImplementation() as (
    teamId: string
  ) => Promise<unknown>
  handle.switchTeam.mockImplementation(async (teamId: string) => {
    const session = await switchSession(teamId)
    real.serverTeam = teamId === 'team-2' ? 'team-2' : 'team-1'
    return session
  })
  const approve = (clerum.rpc as unknown as { approveToolCall: ReturnType<typeof vi.fn> })
    .approveToolCall
  approve.mockImplementation(async (agent: string, taskId: string, requestId: string) => {
    const k7 = real.k7
    if (!k7.checked) {
      k7.checked = true
      if (
        clerum.rpc.loadSessionMessages.mock.calls.length !== k7.loads ||
        clerum.rpc.wakeHost.mock.calls.length !== k7.wakes
      ) {
        violation(real, 'K7', 'a transcript read or a wake left before the first decide')
      }
      witness('K7 judged at a decide')
    }
    real.approves.push({ agent, taskId, requestId })
    // The decide converges through a reconcile: an own terminal forces heads (K3).
    grantForcedHead(real)
    for (const server of Object.values(real.servers)) {
      const row = server
        .rows()
        .find(
          r =>
            r.hostRef === agent &&
            r.activeTaskId === taskId &&
            r.pendingApproval &&
            pendingRequestOf(r) === requestId
        )
      if (!row) continue
      // The resumed task runs to its end: the catalog row turns idle with new activity.
      replaceRow(real, row, dbRow(row.hostRef, row.chatId, now(), { title: row.title }))
      debug(`  approve ${agent} ${taskId} ${requestId} ok at=${now()}`)
      return undefined
    }
    debug(`  approve ${agent} ${taskId} ${requestId} refused`)
    // The host no longer waits on that request (resolved elsewhere, or the task moved on).
    return failures.notPending
  })

  traceLines = []
  debug(`setup ${JSON.stringify(counts)}`)
  // Boot unscheduled, then the scheduler owns every read.
  clerum.catalog.listSessions.mockImplementation((query: CatalogSessionsQuery = {}) =>
    answer(query, issue())
  )
  resetTableProbe()
  real.app = renderAppController(useModelTable)
  await waitFor(() => expect(view(real).isAuthenticated).toBe(true), { timeout: 10_000 })
  await waitFor(() => expect(view(real).initialExperienceLoading).toBe(false), {
    timeout: 10_000,
  })
  await waitFor(() => expect(servers['team-1'].calls.length).toBeGreaterThan(0), {
    timeout: 10_000,
  })
  await settle(6)
  clerum.catalog.listSessions.mockImplementation((query: CatalogSessionsQuery = {}) => {
    const issuedTeam = issue()
    const tail = trackTail(real, query)
    const scheduled = real.readAtIssue
      ? scheduler.schedule(answer(query, issuedTeam), 'listSessions (as sent)')
      : scheduledList(query, issuedTeam)
    if (tail) {
      scheduled.then(
        () => {
          tail.state = 'ok'
        },
        (error: unknown) => {
          tail.state = error === failures.rateLimit ? 'rateLimited' : 'failed'
        }
      )
    }
    scheduled.catch((error: unknown) => {
      // Only a 429 of the current scope generation sets the window.
      if (error === failures.rateLimit && currentServerTeam(real) === issuedTeam) {
        real.retryUntil = Math.max(real.retryUntil, now() + RETRY_AFTER_S * 1000)
      }
    })
    return scheduled
  })
  clerum.rpc.loadSessionMessages.mockImplementation(scheduledLoad)
  clerum.chat.getIndex.mockImplementation((agentRef: string) =>
    real.indexUnscheduled ? clerum.readIndex(agentRef) : scheduledIndex(agentRef)
  )
  clerum.chat.listTombstones.mockImplementation(() =>
    real.readAtIssue ? tombstonesAsSent() : scheduledTombstones()
  )
  clerum.chat.delete.mockImplementation(
    (agentRef: string, chatId: string, fence: ChatDeleteFence) => {
      real.deleting.add(`${agentRef}:${chatId}`)
      const answered = scheduledDelete(agentRef, chatId, fence)
      // Registered before the controller awaits it: the model knows first.
      answered.then(
        () => {
          real.deleting.delete(`${agentRef}:${chatId}`)
          real.deleted.add(`${agentRef}:${chatId}`)
          witness('deletes resolved')
          debug(`  deleted ${agentRef}:${chatId}`)
        },
        () => {
          real.deleting.delete(`${agentRef}:${chatId}`)
        }
      )
      return answered
    }
  )
  clerum.chat.listUnackedTombstones.mockImplementation(scheduledUnacked)
  clerum.chat.ackTombstones.mockImplementation(scheduledAck)
  clerum.catalog.hideSessions.mockImplementation(scheduledHide)
  // K1: booting on the chat route wakes nothing.
  if (clerum.rpc.wakeHost.mock.calls.length > 0) violation(real, 'K1', 'boot sent a wake')
  real.atRest = true
  debug('booted')
  return real
}

async function producedFailures(): Promise<Real['failures']> {
  return {
    server: await serverError(),
    rateLimit: await rateLimited(String(RETRY_AFTER_S)),
    cursor: await invalidCursor(),
    longCursor: await longCursorRejection(),
    revoked: await ipcHostAccessRevoked('rpc:renameSession'),
    hideRateLimit: await hideRateLimited(String(RETRY_AFTER_S)),
    hideServer: await hideServerError(),
    hideBadRequest: await hideBadRequest(),
    sendRefused: await ipcHttpError('rpc:invokeHostMessage', 401, 'Unauthorized', {
      error: 'expired',
    }),
    notPending: await hostApproveAnswer(
      new Response(JSON.stringify({ success: false, error: 'No pending approval for request' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    ),
  }
}

/** The host's answer to an approve, through the real RPC client. */
async function hostApproveAnswer(response: Response): Promise<ApprovalDecisionResult> {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
  try {
    return await new RpcProxyClient().approveToolCall('rpc-token', A, 'task', 'request')
  } finally {
    fetchMock.mockRestore()
  }
}

/** The request a suspended catalog row waits on, as its transcript names it. */
function pendingRequestOf(row: SessionCatalogDbRow): string | undefined {
  if (!row.pendingApproval || !row.activeTaskId) return undefined
  const connect = row.pendingConnect as { requestId: string } | null
  return connect ? connect.requestId : `plain-${row.activeTaskId}`
}

async function runModel(options: {
  seed: number
  numRuns: number
  path?: string
  races?: boolean
  commands?: Array<fc.Arbitrary<fc.AsyncCommand<Model, Real>>>
}) {
  const { races = false, commands: arbs, ...params } = options
  tally.clear()
  const failures = await producedFailures()
  const counts = races
    ? fc.record({
        team1: fc.integer({ min: 0, max: 110 }),
        team2: fc.integer({ min: 0, max: 8 }),
        shared: fc.integer({ min: 0, max: 6 }),
        readAtIssue: fc.boolean(),
      })
    : fc.record({ team1: fc.integer({ min: 0, max: 110 }), team2: fc.integer({ min: 0, max: 8 }) })
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      counts,
      fc.commands(arbs ?? (races ? raceCommandArbs : commandArbs), {
        maxCommands: 18,
        size: 'max',
      }),
      async (scheduler, counts, commands) => {
        const real = await setup(scheduler, counts, failures)
        try {
          assertClean(real)
          await fc.asyncModelRun(() => ({ model: {}, real }), commands)
          await finalHead(real)
        } finally {
          // A run that failed may not drain: teardown goes on regardless, and
          // the failure is what fast-check reports.
          await drain(real).catch(() => undefined)
          real.app.unmount()
          // The unmounted controller still finishes its work through
          // `window.clerum`; let it land in this run's store, not the next one's.
          await drain(real).catch(() => undefined)
          await storeIdle()
          await settle(10)
          cleanup()
          vi.restoreAllMocks()
          vi.useRealTimers()
          uninstallMockClerum()
        }
      }
    ),
    { ...params, endOnFailure: true }
  )
}

describe('session lists — reference model (F4d2)', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
    uninstallMockClerum()
  })

  it('agree with the catalog model for scheduled sequences', async () => {
    await runModel({ seed: SEED, numRuns: RUNS, path: process.env.LIST_MODEL_PATH })
    debug(JSON.stringify(Object.fromEntries(tally)))
    // Liveness witnesses: first sends of every outcome ran, and some chat whose
    // first send the server never took was judged past the grace.
    if (!process.env.LIST_MODEL_PATH) {
      for (const outcome of ['accepted', 'failed', 'rejected', 'answered']) {
        expect(witnessed.get(`sendFirst ${outcome}`) ?? 0, outcome).toBeGreaterThan(0)
      }
      expect(witnessed.get('L-F1 past grace') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('renamePending') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('remoteListLocal') ?? 0).toBeGreaterThan(0)
      // A chat the catalog proves is too rare in this mix to require here (one
      // run in a hundred reached it, and any change upstream of the walk moves
      // it); the dedicated test below requires both of its witnesses.
      expect(witnessed.get('T-R1 rows checked') ?? 0).toBeGreaterThan(0)
    }
  }, 600_000)

  // The same model with the commands around a chat the catalog proves (V36):
  // answered at once, listed with messages, hidden elsewhere, restarts and the
  // clock past the grace. In the full mix that sequence is too rare to judge.
  it('keeps a chat the catalog proved out of the lists once hidden, across restarts', async () => {
    witnessed.clear()
    await runModel({
      seed: SEED + 1,
      numRuns: Math.max(20, Math.round(RUNS / 2)),
      path: process.env.LIST_MODEL_PROVEN_PATH,
      commands: [
        fc.constant(new SelectAgent(A, 'rest')),
        ...[1, 2, 3].map(() => settleArb.map(after => new SendFirst('answered', after))),
        settleArb.map(after => new SendFirst('failed', after)),
        ...[1, 2, 3].map(() =>
          fc.tuple(pickArb, settleArb).map(([pick, after]) => new RemoteListLocal(pick, after))
        ),
        ...[1, 2].map(() =>
          fc.tuple(pickArb, settleArb).map(([pick, after]) => new RemoteHideLocal(pick, after))
        ),
        fc.constant(new SettledHead('rest')),
        fc.constant(new SettledHead('rest')),
        ...[1, 2].map(() => settleArb.map(after => new MarkLost(after))),
        ...[1, 2, 3].map(() => fc.constant(new ProveWithLostMark('rest'))),
        ...[1, 2].map(() => fc.constant(new HideAndRevisit('rest'))),
        settleArb.map(after => new SelectAgent(B, after)),
        settleArb.map(after => new SelectAgent(A, after)),
        settleArb.map(after => new AdvanceClock(CATALOG_LAG_GRACE_MS + 1_000, after)),
        settleArb.map(after => new Focus(after)),
        fc.constant(new Restart('rest')),
        settleArb.map(after => new TeamSwitch(after)),
      ],
    })
    if (!process.env.LIST_MODEL_PROVEN_PATH) {
      expect(witnessed.get('catalog-proven chats judged') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('proven mark on disk') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('catalog-proven chats judged with the mark lost') ?? 0).toBeGreaterThan(
        0
      )
    }
  }, 600_000)

  // A chat the server never took, deleted here. Its hide still goes
  // out (also again after a failed POST) and the catalog takes the unknown key;
  // the chat never shows again, across restarts and team switches (S2, L3).
  it('hides and keeps out a chat deleted here before the server took it', async () => {
    witnessed.clear()
    await runModel({
      seed: SEED + 2,
      numRuns: Math.max(20, Math.round(RUNS / 2)),
      path: process.env.LIST_MODEL_DELETED_PATH,
      commands: [
        ...[1, 2].map(() => fc.constant(new SelectAgent(A, 'rest'))),
        // Weighted: a delete needs a first send before it.
        ...[1, 2, 3, 4].map(() =>
          fc
            .tuple(
              fc.constantFrom<'accepted' | 'failed' | 'rejected' | 'answered'>(
                'failed',
                'failed',
                'rejected',
                'answered',
                'accepted'
              ),
              settleArb
            )
            .map(([outcome, after]) => new SendFirst(outcome, after))
        ),
        ...[1, 2].map(() =>
          fc.tuple(pickArb, settleArb).map(([pick, after]) => new RemoteListLocal(pick, after))
        ),
        ...[1, 2, 3].map(() =>
          fc.tuple(pickArb, settleArb).map(([pick, after]) => new DeleteLocalChat(pick, after))
        ),
        fc.tuple(pickArb, settleArb).map(([pick, after]) => new DeleteChat(pick, after)),
        fc.constant(new ListAfterLocalDelete('rest')),
        fc.tuple(pickArb, settleArb).map(([pick, after]) => new HideElsewhere(pick, after)),
        ...[1, 2].map(() =>
          fc
            .tuple(
              fc.constantFrom<'rateLimit' | 'server' | 'badRequest'>(
                'server',
                'server',
                'rateLimit',
                'badRequest'
              ),
              settleArb
            )
            .map(([kind, after]) => new FailNextHide(kind, after))
        ),
        fc.constant(new SettledHead('rest')),
        settleArb.map(after => new AdvanceClock(CATALOG_LAG_GRACE_MS + 1_000, after)),
        settleArb.map(after => new Focus(after)),
        fc.constant(new Restart('rest')),
        settleArb.map(after => new TeamSwitch(after)),
      ],
    })
    if (!process.env.LIST_MODEL_DELETED_PATH) {
      expect(witnessed.get('deleted unacknowledged chats judged') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('hides of chats the server never saw') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('unacknowledged hide sent again') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('deleted chat listed by the catalog') ?? 0).toBeGreaterThan(0)
    }
  }, 600_000)

  // Same model and invariants; the commands add the race holes and shared
  // sessions. Kept apart so the sequences above keep exploring what they did.
  it('agree with the catalog model across the race holes', async () => {
    await runModel({
      seed: RACES_SEED,
      numRuns: RUNS,
      path: process.env.LIST_MODEL_RACES_PATH,
      races: true,
    })
    debug(JSON.stringify(Object.fromEntries(tally)))
    // With the fixed seed and run count, every hole is reached: a generator
    // change that stops reaching one fails here instead of passing vacuously.
    if (!process.env.LIST_MODEL_RACES_PATH && !process.env.LIST_MODEL_RACES_SEED && RUNS >= 100) {
      for (const hole of [
        'overlapping heads',
        'hold across head',
        'delete across hold',
        'delete of a shared session across a switch',
        'terminal of a rejoined task',
        'hydrated across reread (none)',
        'hydrated across reread (rejoin)',
        'outbox catch-ups (send)',
        'pages of an ended task the outbox lags',
        'rejoined chats judged past the grace before the catch-up',
        'hide posts (rateLimit)',
        'hide posts (server)',
        'hide posts (badRequest)',
        'acks rejected',
        'hide timers fired',
        'hides judged after a capped one',
      ]) {
        expect(tally.get(hole) ?? 0, `${hole} was never reached`).toBeGreaterThan(0)
      }
    }
  }, 600_000)

  // The same model around deleting chats the catalog still lists, badged and
  // suspended on a connect (L3-del): pages, heads, completions, team switches
  // and restarts land inside and after the held `chat:delete`. In the full mix
  // a page inside a delete is too rare to judge.
  it('keeps a deleted chat out of the session FSM and of OAuth resumes (L3-del)', async () => {
    witnessed.clear()
    await runModel({
      // Most seeds of this mix never buffer a completion, so the L8 buffer
      // witness below would fail; this one reaches all three K7/L8 witnesses.
      seed: SEED + 4,
      numRuns: Math.max(20, Math.round(RUNS / 2)),
      path: process.env.LIST_MODEL_RESEED_PATH,
      commands: [
        ...[1, 2, 3].map(() =>
          fc
            .tuple(
              pickArb,
              fc.constantFrom<'connectX' | 'approval' | 'resolved'>(
                'connectX',
                'connectX',
                'approval',
                'resolved'
              ),
              settleArb
            )
            .map(([pick, kind, after]) => new RemoteApproval(pick, kind, after))
        ),
        ...[1, 2].map(() =>
          fc.tuple(pickArb, settleArb).map(([pick, after]) => new DeleteChat(pick, after))
        ),
        ...[1, 2].map(() =>
          fc.tuple(pickArb, settleArb).map(([pick, after]) => new DeleteBadged(pick, after))
        ),
        ...[1, 2].map(() => settleArb.map(after => new Focus(after))),
        fc.constant(new SettledHead('rest')),
        settleArb.map(after => new OauthCompleted(X, after)),
        fc
          .tuple(agentArb, pickArb, settleArb)
          .map(([agent, pick, after]) => new OpenSession(agent, pick, after)),
        fc.tuple(agentArb, settleArb).map(([agent, after]) => new SelectAgent(agent, after)),
        settleArb.map(after => new AdvanceClock(PAST_COOLDOWN_MS, after)),
        settleArb.map(after => new TeamSwitch(after)),
        fc.constant(new Restart('rest')),
      ],
    })
    if (!process.env.LIST_MODEL_RESEED_PATH) {
      expect(witnessed.get('deletes resolved') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('catalog re-seed inside a delete') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('L3-del deleted chats judged') ?? 0).toBeGreaterThan(0)
      // K7 and both arms of L8 only judge a completion that finds a connect to
      // resume. This mix is built around connects, so it carries their witnesses
      // and the full mix keeps its draw free.
      expect(witnessed.get('K7 judged at a decide') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('L8 immediate targets') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('L8 buffered targets judged') ?? 0).toBeGreaterThan(0)
    }
  }, 600_000)

  // Sequences that once read wrong to the model, kept so it stays right about
  // them: a terminal after a completion's decide is local activity (11, 13),
  // a buffered completion decides a chat that opens later (12), a decide the
  // host refuses still ends in a local terminal (20), and an entry hydrated in
  // one team is no local activity in the next team's list after its index is
  // read again (2).
  it.each<{ seed: number; numRuns: number }>([
    { seed: 2, numRuns: 25 },
    { seed: 11, numRuns: 20 },
    { seed: 12, numRuns: 20 },
    { seed: 13, numRuns: 20 },
    { seed: 20, numRuns: 45 },
  ])(
    'keeps the sequences of seed $seed green',
    async options => {
      await runModel(options)
    },
    600_000
  )
})
