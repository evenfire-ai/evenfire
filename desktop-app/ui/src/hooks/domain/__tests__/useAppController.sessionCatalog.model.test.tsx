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
 * - `createCatalogFeeds`: the engine, to drive `loadMore` the way the All
 *   sessions table will (C10 is not wired yet), and each publication;
 * - `createSessionFsmStore`: every dispatch with the entry before and after,
 *   and the store, to read the FSM at rest.
 *
 * Invariants of this phase (spec 38 `05`, A4, reparto r16g):
 * - T-R1 at rest: a rename the host holds (`RenamePending`) shows on every row
 *   of its chat in either list, also rows a feed added after the rename;
 * - L1 after `FinalHead`, which includes L-F1: a chat created here whose first
 *   send failed or was withdrawn stays listed past the grace (the model knows
 *   which chats the server took from its own commands, not from the index);
 *   S1 and S3 (scope) at rest after every settled
 *   command; S3 (no head published under a lower `issueSeq`) per publication;
 * - S4 and L7 per catalog dispatch, against the rule as A4 states it;
 *   S11 at rest; S7 (no OS notification) always;
 * - L8, S10, K7 around the OAuth completion (E24);
 * - L3 for a chat whose `chat:delete` resolved (E5, held by the scheduler): no
 *   catalog page creates or changes its entry, and at rest it has no `catalog`
 *   entry and no connect an OAuth completion would resume;
 * - S6 for commands that are not a user selection;
 * - K1 (no `rpc:listSessions` ever; no wake from list commands) and K3 (head
 *   spacing per feed, nothing inside Retry-After, one tail per `loadMore`).
 *
 * Seed: LIST_MODEL_SEED (fixed default), LIST_MODEL_PATH to replay one run,
 * LIST_MODEL_RUNS (default below) for the run count.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, waitFor } from '@testing-library/react'
import fc, { type Scheduler } from 'fast-check'
import type { SessionCatalogDbRow } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS, CATALOG_PAGE_LIMIT } from '@constants/sessionCatalog'
import { dbRow, suspendedHostRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { RpcProxyClient } from '../../../../../src/rpcProxyClient'
import type {
  ApprovalDecisionResult,
  CatalogSessionsQuery,
  ChatDeleteFence,
  SessionMessagesResult,
} from '../../../../../src/types'
import type { CatalogFeeds } from '../catalogFeeds'
import type { CatalogPublication } from '../catalogFeeds.types'
import type { SessionFsmEvent, SessionFsmState, SessionFsmStore } from '../sessionFsm'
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
/** Opt-in tally of what the runs reached, to see the oracle is not vacuous. */
const tally = new Map<string, number>()
function count(what: string, n = 1) {
  if (DEBUG) tally.set(what, (tally.get(what) ?? 0) + n)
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
   * read or a page that lists it (A4 Fuera), so its row is accepted either way.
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
   * disk still lacks it, so they may show as drafts again (A4 Fuera).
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
  }
  /** K7: transcript reads and wakes when the completion fired, checked at the first decide. */
  k7: { loads: number; wakes: number; checked: boolean }
  /** Chats whose `chat:delete` resolved (E5): `agent:chatId`. */
  deleted: Set<string>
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
    // L3: the catalog neither creates nor changes the entry of a deleted chat.
    const chat = d.key.replace('::', ':')
    if (real.deleting.has(chat) && d.after !== d.before) witness('catalog re-seed inside a delete')
    if (real.deleted.has(chat)) {
      count('L3 pages of deleted chats')
      if (d.after !== d.before) {
        violation(real, 'L3', `${d.key}: a page changed the entry of a deleted chat`)
      }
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
    const team = currentServerTeam(real)
    // A chat created here carries no team prefix; the current team's catalog
    // may list it (`RemoteListLocal`).
    const [fsmAgent, fsmChatId] = d.key.split('::') as [string, string]
    const listedHere = real.servers[team]
      .rows()
      .some(r => r.hostRef === fsmAgent && r.chatId === fsmChatId)
    if (
      d.after !== d.before &&
      !d.key.includes(`::${teamPrefix(team)}`) &&
      !(listedHere && real.answeredHere.has(`${fsmAgent}:${fsmChatId}`))
    ) {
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
  // The engine's own stamp wins while it lives: the index stamps when the disk
  // write lands, which can be a command later than the message.
  const bump = real.bumps.get(key)
  if (bump !== undefined) return bump
  const entry = real.local.get(key)
  const indexed = entry && (entry.origin === 'local' || locallyWritten(real).has(key))
  return indexed ? entry.at : -Infinity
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
  const v = view(real)
  const key = (r: { agent: string; chatId: string }) => `${r.agent}:${r.chatId}`
  // Either way is accepted for two kinds of local row:
  // - local activity on a chat no feed held: it is dropped, and the chat shows
  //   from the next index read or head on (accepted out of scope);
  // - an unsent chat whose create lost its race is not announced, and shows
  //   from the next read of its index on (preexisting);
  // - a chat whose local writes were all issued before a hydration created its
  //   entry: the entry keeps the server mark until a later write, so a re-read
  //   index does not count those writes as local activity (accepted out of scope).
  const beforeCreate = writtenOnlyBeforeCreate(real)
  const undetermined = new Set([
    ...real.unloadedActivity,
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
    const head = real.headRows.get('all') ?? []
    const model = expected
      .slice(0, 8)
      .map(r => {
        const row = head.find(h => h.hostRef === r.agent && h.chatId === r.chatId)
        const local = localActivity(real, key(r))
        return `${key(r)}@${r.at}(server ${row ? Number(row.lastActivityAt) : '-'}, local ${local})`
      })
      .join(' ')
    expect(label(all), `L1 all\nmodel: ${model}\n${trail(real)}`).toBe(label(expected))
    sameMembers('L1 all', all, expected)
  }
  const selected = v.selectedAgent
  if (selected && feeds.agent) {
    const active = v.activeChatId ? `${selected}:${v.activeChatId}` : null
    const actual = v.chatList.map(s => ({ agent: selected, chatId: s.id }))
    const expected = expectedFeed(real, selected)
    // The open chat keeps its row out of chain, also when the head that merged
    // it auto-selected another one (A4 Fuera, r8).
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
    // S1: access and scope of every visible row.
    if (!(real.agentNames as string[]).includes(row.agent)) {
      violation(real, 'S1', `${row.agent}:${row.chatId} is out of the agent list`)
    }
    if (v.isHostAccessBlocked(row.agent)) {
      violation(real, 'S1', `${row.agent}:${row.chatId} belongs to a held host`)
    }
    if (
      !createdKeys.has(`${row.agent}:${row.chatId}`) &&
      !row.chatId.startsWith(teamPrefix(team))
    ) {
      violation(real, 'S1', `${row.agent}:${row.chatId} is from another team (now ${team})`)
    }
  }
  // L3: a deleted chat keeps no catalog badge and nothing a completion resumes.
  for (const chat of real.deleted) {
    witness('L3 deleted chats judged')
    const key = chat.replace(':', '::')
    const entry = probe.fsm?.getState(key)
    if (entry?.source === 'catalog') {
      violation(real, 'L3', `${key}: a catalog entry outlived its delete`)
    }
    if (connectOf(entry)) violation(real, 'L3', `${key}: a connect outlived its delete`)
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
  checkTR1(real)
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
 * until the feed's next head after that hydration landed (A4 Fuera).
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
      // A facade's auto-select opens a chat and wakes its host (S6; A4 Fuera, G1r3-B15).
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
 * E2: the All sessions filter; no feed of its own yet (C10 lands in F6). From
 * the chat route it opens the sessions tab first, a navigation that re-runs the
 * selection (E15), so it counts as a selection here.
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
    real.clerum.rpc.renameSession.mockRejectedValueOnce(real.failures.revoked)
    // The held rename replaces a pending rename of the same chat, if any.
    real.pendingTitles.delete(`${this.agent}:held`)
    // A millisecond on each side, so a page's issue time says on which side of the hold it left.
    real.clock.offset += 1
    const wasHeld = view(real).isHostAccessBlocked(this.agent)
    await gesture(real, () =>
      view(real).handleRenameChatForAgent(this.agent, `${this.agent}-x`, 'held')
    )
    if (!wasHeld && view(real).isHostAccessBlocked(this.agent)) real.holdAt.set(this.agent, now())
    real.clock.offset += 1
  }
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
    server.setRows(rows.map(r => (r === target ? { ...r, lastActivityAt: now() } : r)))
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
    const keys = [...real.answeredHere].filter(k => !listed.has(k))
    if (keys.length === 0) return
    const [agent, chatId] = keys[this.pick % keys.length]!.split(':') as [string, string]
    real.clock.offset += 1_000
    server.addRows([dbRow(agent, chatId, now(), { messageCount: 2 })])
    real.listedHere.add(`${agent}:${chatId}`)
    witness('remoteListLocal')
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
    server.setRows(rows.map(r => (r === target ? next : r)))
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
    server.setRows(
      rows.map(r =>
        r === target ? dbRow(r.hostRef, r.chatId, Number(r.lastActivityAt), { title: r.title }) : r
      )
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
    const row = rows[this.pick % rows.length]!
    const start = async () => {
      const deletion = await view(real).captureChatDeleteFence(row.agentRef)
      return view(real).handleDeleteChatForAgent(row.agentRef, row.id, deletion)
    }
    if (this.after === 'rest') {
      await gesture(real, start)
      return
    }
    // Left in flight: the next commands land inside the held `chat:delete`.
    act(() => {
      void start().catch(() => undefined)
    })
  }
}

/**
 * E5 on a chat the catalog shows suspended, with a head asked while the delete
 * is held: the page that answers it may land inside the delete (L3).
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
    const row = rows[this.pick % rows.length]!
    act(() => {
      void (async () => {
        const deletion = await view(real).captureChatDeleteFence(row.agentRef)
        return view(real).handleDeleteChatForAgent(row.agentRef, row.id, deletion)
      })().catch(() => undefined)
    })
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

class RateLimitNext extends Step {
  label() {
    return 'rateLimitNext'
  }
  async apply(real: Real) {
    real.rateLimitNext = true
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
    real.completions = []
    real.expectedDecides = []
    real.app = renderAppController()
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

function clearFaults(real: Real) {
  real.failNextHead = false
  real.rateLimitNext = false
  real.rejectNextTail = false
  real.staleNextTail = false
  real.longNextCursor = false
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
  await drain(real)
  real.clock.offset += PAST_EVERY_WINDOW_MS
  const activeAtHead = activeKey(real)
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await drain(real)
  real.atRest = true
  await syncLocalIndex(real)
  checkAtRest(real)
  assertClean(real)
  checkL1(real, { all: true, agent: true }, activeAtHead)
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

const agentArb = fc.constantFrom<Agent>(A, B, C)
const pickArb = fc.nat({ max: 200 })

const commandArbs: Array<fc.Arbitrary<fc.AsyncCommand<Model, Real>>> = [
  ...[1, 2].map(() =>
    fc
      .tuple(agentArb, pickArb, settleArb)
      .map(([agent, pick, after]) => new OpenSession(agent, pick, after))
  ),
  fc.tuple(agentArb, settleArb).map(([agent, after]) => new SelectAgent(agent, after)),
  fc
    .tuple(fc.constantFrom<Agent | null>(A, B, null), settleArb)
    .map(([agent, after]) => new SetFilter(agent, after)),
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
    async () => 0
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
  counts: { team1: number; team2: number },
  failures: Real['failures']
): Promise<Real> {
  runId += 1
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
    fsmModel: new Map(),
    completions: [],
    expectedDecides: [],
    decided: [],
    failures,
    k7: { loads: 0, wakes: 0, checked: true },
    deleted: new Set(),
    deleting: new Set(),
  } as unknown as Real

  const original = handle.refreshCatalog.getMockImplementation() as () => Promise<unknown>
  handle.refreshCatalog.mockImplementation(async () => {
    const catalog = (await original()) as Record<string, unknown>
    return { ...catalog, agentNames: [...real.agentNames], userAgentNames: [...real.agentNames] }
  })

  probe.onPublish = publication => {
    for (const item of publication.items) {
      const key = `${item.agent}:${item.chatId}`
      if (item.messageCount > 0 && real.answeredHere.has(key)) real.catalogProven.add(key)
    }
    // S1: a page that left before a hold brings no row of that host, even once released.
    for (const item of publication.items) {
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

  const answer = (query: CatalogSessionsQuery) => {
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
    const server = real.servers[real.serverTeam]
    const headCall: Real['headCalls'][number] | null =
      cursor === undefined ? { order: ++real.order, feed, rows: server.rows() } : null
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
    query: CatalogSessionsQuery = {}
  ) {
    return answer(query)
  })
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
      const rows = server.rows()
      const row = rows.find(
        r =>
          r.hostRef === agent &&
          r.activeTaskId === taskId &&
          r.pendingApproval &&
          pendingRequestOf(r) === requestId
      )
      if (!row) continue
      // The resumed task runs to its end: the catalog row turns idle with new activity.
      server.setRows(
        rows.map(r => (r === row ? dbRow(r.hostRef, r.chatId, now(), { title: r.title }) : r))
      )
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
    answer(query)
  )
  real.app = renderAppController()
  await waitFor(() => expect(view(real).isAuthenticated).toBe(true), { timeout: 10_000 })
  await waitFor(() => expect(view(real).initialExperienceLoading).toBe(false), {
    timeout: 10_000,
  })
  await waitFor(() => expect(servers['team-1'].calls.length).toBeGreaterThan(0), {
    timeout: 10_000,
  })
  await settle(6)
  clerum.catalog.listSessions.mockImplementation((query: CatalogSessionsQuery = {}) => {
    const issuedTeam = real.serverTeam
    const scheduled = scheduledList(query)
    scheduled.catch((error: unknown) => {
      // Only a 429 of the current scope generation sets the window.
      if (error === failures.rateLimit && currentServerTeam(real) === issuedTeam) {
        real.retryUntil = Math.max(real.retryUntil, now() + RETRY_AFTER_S * 1000)
      }
    })
    return scheduled
  })
  clerum.rpc.loadSessionMessages.mockImplementation(scheduledLoad)
  clerum.chat.getIndex.mockImplementation(scheduledIndex)
  clerum.chat.listTombstones.mockImplementation(scheduledTombstones)
  // E5: the delete reaches storage when the scheduler says so, so pages and
  // reads land inside it.
  const storeDelete = clerum.chat.delete.getMockImplementation()!
  clerum.chat.delete.mockImplementation(
    (agentRef: string, chatId: string, fence: ChatDeleteFence) => {
      real.deleting.add(`${agentRef}:${chatId}`)
      const answered = scheduler
        .schedule(Promise.resolve(), `deleteChat ${agentRef}:${chatId}`)
        .then(() => storeDelete(agentRef, chatId, fence) as Promise<unknown>)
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
  commands?: Array<fc.Arbitrary<fc.AsyncCommand<Model, Real>>>
}) {
  const { commands: arbs = commandArbs, ...runOptions } = options
  const failures = await producedFailures()
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.record({ team1: fc.integer({ min: 0, max: 110 }), team2: fc.integer({ min: 0, max: 8 }) }),
      fc.commands(arbs, { maxCommands: 18, size: 'max' }),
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
    { ...runOptions, endOnFailure: true }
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
      expect(witnessed.get('catalog-proven chats judged') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('proven mark on disk') ?? 0).toBeGreaterThan(0)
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

  // The same model around deleting chats the catalog still lists, badged and
  // suspended on a connect (L3): pages, heads, completions, team switches and
  // restarts land inside and after the held `chat:delete`. In the full mix a
  // page inside a delete is too rare to judge.
  it('keeps a deleted chat out of the session FSM and of OAuth resumes (L3)', async () => {
    witnessed.clear()
    await runModel({
      seed: SEED + 2,
      numRuns: Math.max(20, Math.round(RUNS / 2)),
      path: process.env.LIST_MODEL_DELETE_PATH,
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
    if (!process.env.LIST_MODEL_DELETE_PATH) {
      expect(witnessed.get('deletes resolved') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('catalog re-seed inside a delete') ?? 0).toBeGreaterThan(0)
      expect(witnessed.get('L3 deleted chats judged') ?? 0).toBeGreaterThan(0)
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
