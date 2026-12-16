import { afterAll, describe, expect, it } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import fc from 'fast-check'
import { buildSessionCatalogPage } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { CATALOG_USER_ID, dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import {
  type SessionFsmEffect,
  type SessionFsmEvent,
  type SessionFsmState,
  type SessionFsmStore,
  createSessionFsmStore,
  seedCatalogSnapshots,
  seedSessionSnapshots,
  settleIdleSnapshot,
} from '../sessionFsm'

/**
 * One chat's entry driven by catalog pages, local events, Host reads and
 * connectivity, through the real store, against a reference model written from
 * the catalog design, not from the reducer's code:
 *
 * - a page lands only when its sequence is above the last one applied and the
 *   scope floor, and no local event falls within the outbox grace before it;
 * - a landed page replaces the phase, except a pending approval of the task the
 *   entry is already awaiting, which keeps its card and its dedupe; a page
 *   applied by that general rule marks the entry `catalog`;
 * - every local life event that is not dropped as obsolete hands a `catalog`
 *   entry back to `local`;
 * - a reconcile runs in three steps that other commands interleave with: it
 *   starts (and captures the epoch), the Host answers (or the network fails,
 *   and the chat goes offline), and it finishes after a gap;
 * - the Host is the truth for a catalog badge when its read started with no
 *   send since and it answered `idle` (or live with a task); any other idle
 *   settle leaves a live catalog badge to the catalog, and a chat this device
 *   follows keeps its live phase against an idle read. Over `offline`, the
 *   base rule applies: a non-live read lands;
 * - an approval notifies once per request; a badge dedupe stands for one task
 *   and lapses when the entry leaves `awaiting_approval`.
 *
 * Host snapshots are built the way the controller builds them: the idle branch
 * with the real `settleIdleSnapshot`, a read without epoch with the real
 * `seedSessionSnapshots`. Pages are encoded by the contract's producer. Replay
 * with `FC_SEED` (and `FC_PATH`).
 */

const AGENT = 'agent-a'
const CHAT = 'chat-1'
const KEY = makeTaskKey(AGENT, CHAT)
const T0 = Date.UTC(2026, 11, 8, 12)
const MIN = 60_000
const TASKS = ['t1', 't2'] as const
const REQUESTS = ['r1', 'r2'] as const

type Phase = SessionFsmState['phase']
type HostState = 'idle' | 'processing' | 'awaiting_approval'

type CatalogSessionItem = Parameters<typeof seedCatalogSnapshots>[1][number]
type SnapshotEvent = Extract<SessionFsmEvent, { type: 'SERVER_SNAPSHOT' }>

interface Entry {
  phase: Phase
  epoch: number
  task: string | undefined
  card: string | undefined
  source: 'catalog' | 'local' | undefined
  notified: { taskId: string; requestId?: string } | undefined
  /** The Host phase beneath `offline`; only meaningful while offline. */
  underlying: HostState | undefined
  decision: { requestId: string; card: string | undefined; superseded: boolean } | undefined
}

interface Model extends Entry {
  now: number
  issued: number
  floor: number
  lastLocalAt: number | null
  lastSeq: number
  inMap: boolean
  /** When a non-live Host read last landed; the grace it seals protects it (S6). */
  idleAppliedAt: number | null
  /** Set by `online`, consumed by the next Host read (α14). */
  cameBackOnline: boolean
  reconciling: boolean
  /** Bumped when the in-flight reconcile is abandoned (scope reset, held Host). */
  reconcileGeneration: number
  pages: { items: CatalogSessionItem[]; issueSeq: number; issuedAt: number }[]
}

interface Real {
  fsm: SessionFsmStore
  clock: { now: number; seq: number }
  scheduler: fc.Scheduler
  failures: unknown[]
}

const initialEntry: Entry = {
  phase: 'idle',
  epoch: 0,
  task: undefined,
  card: undefined,
  source: undefined,
  notified: undefined,
  underlying: undefined,
  decision: undefined,
}

function freshModel(): Model {
  return {
    ...initialEntry,
    now: T0,
    issued: 0,
    floor: 0,
    lastLocalAt: null,
    lastSeq: 0,
    inMap: false,
    idleAppliedAt: null,
    cameBackOnline: false,
    reconciling: false,
    reconcileGeneration: 0,
    pages: [],
  }
}

const stats = {
  pagesApplied: 0,
  sameTaskMarkedCatalog: 0,
  liveCardKept: 0,
  graceRejected: 0,
  seqRejected: 0,
  notifications: 0,
  hostIdleLoweredCatalog: 0,
  catalogDroppedNoMark: 0,
  catalogDroppedOtherEpoch: 0,
  catalogDroppedNoEpoch: 0,
  hostLiveOnCatalog: 0,
  localKeptAgainstIdle: 0,
  readBeforeSendDropped: 0,
  idleOverOffline: 0,
  idleAfterBackOnline: 0,
  networkFailures: 0,
  graceProtectedIdle: 0,
}

const LIVE: ReadonlySet<Phase> = new Set(['sending', 'processing', 'awaiting_approval'])

function underlyingPhase(m: Entry): Phase {
  return m.phase === 'offline' ? (m.underlying ?? 'idle') : m.phase
}

/** The wildcard dedupe lapses once the entry is no longer awaiting. */
function expireWildcard(m: Model) {
  if (
    m.notified &&
    m.notified.requestId === undefined &&
    underlyingPhase(m) !== 'awaiting_approval'
  ) {
    m.notified = undefined
  }
}

function localLife(m: Model) {
  if (m.source === 'catalog') m.source = 'local'
}

/** Any event this device takes part in seals the catalog clock. */
function seal(m: Model) {
  m.lastLocalAt = m.now
}

function stamp(m: Model) {
  seal(m)
  m.inMap = true
}

function supersede(m: Model) {
  if (m.decision) m.decision = { ...m.decision, superseded: true }
}

function stale(m: Model, taskId: string) {
  return m.task !== undefined && taskId !== m.task
}

function hostPhase(state: string | null | undefined): HostState {
  return state === 'processing' || state === 'awaiting_approval' ? state : 'idle'
}

function observe(entry: SessionFsmState | undefined) {
  return {
    phase: entry?.phase ?? 'idle',
    epoch: entry?.epoch ?? 0,
    task: entry?.activeTaskId,
    card: entry?.pendingApproval?.requestId,
    source: entry?.source,
    notified: entry?.notified
      ? { taskId: entry.notified.taskId, requestId: entry.notified.requestId }
      : undefined,
    underlying: entry?.phase === 'offline' ? entry.offlineUnderlying : undefined,
    decision: entry?.decision
      ? {
          requestId: entry.decision.requestId,
          card: entry.decision.approval?.requestId,
          superseded: entry.decision.superseded,
        }
      : undefined,
  }
}

function assertAgrees(m: Model, r: Real, label: string) {
  const expected = {
    phase: m.phase,
    epoch: m.epoch,
    task: m.task,
    card: m.card,
    source: m.source,
    notified: m.notified
      ? { taskId: m.notified.taskId, requestId: m.notified.requestId }
      : undefined,
    underlying: m.phase === 'offline' ? m.underlying : undefined,
    decision: m.decision ? { ...m.decision } : undefined,
  }
  expect(observe(r.fsm.getState(KEY)), label).toEqual(expected)
  expect(r.fsm.getCatalogClock(KEY), `${label} (clock)`).toEqual({
    lastLocalEventAt: m.lastLocalAt,
    lastCatalogSeq: m.lastSeq,
  })
}

function notifications(effects: SessionFsmEffect[]) {
  return effects.filter(effect => effect.type === 'emit_approval_notification')
}

/**
 * The reference rule for a Host snapshot, followed by the real dispatch and the
 * A4 predicates that do not depend on the model (S1, S2, S3, L1, L1b).
 * `hostIdle` is the model's own Host answer, never read from the event: the
 * event's mark is the producer's output under test.
 */
function applyHostSnapshot(
  m: Model,
  r: Real,
  event: SnapshotEvent,
  hostIdle: boolean,
  label: string
) {
  const snapLive = event.state !== 'idle'
  const before = r.fsm.getState(KEY)
  const clockBefore = r.fsm.getCatalogClock(KEY)
  let outcome: 'obsolete' | 'dropped' | 'kept' | 'applied'

  if (event.snapshotEpoch !== undefined && event.snapshotEpoch < m.epoch) {
    // The read started before a newer local send: it says nothing about it.
    outcome = 'obsolete'
    stats.readBeforeSendDropped += 1
  } else if (LIVE.has(m.phase) && !snapLive) {
    if (m.source === 'catalog') {
      const current = event.snapshotEpoch === m.epoch
      if (current && hostIdle) {
        outcome = 'applied'
        stats.hostIdleLoweredCatalog += 1
        if (m.cameBackOnline) stats.idleAfterBackOnline += 1
      } else {
        outcome = 'dropped'
        if (event.snapshotEpoch === undefined) stats.catalogDroppedNoEpoch += 1
        else if (!current) stats.catalogDroppedOtherEpoch += 1
        else stats.catalogDroppedNoMark += 1
      }
    } else {
      outcome = 'kept'
      stats.localKeptAgainstIdle += 1
    }
  } else {
    outcome = 'applied'
    if (snapLive && m.source === 'catalog') stats.hostLiveOnCatalog += 1
    if (!snapLive && m.phase === 'offline') stats.idleOverOffline += 1
  }

  if (outcome === 'applied') {
    m.phase = hostPhase(event.state)
    m.task = event.activeTaskId
    m.card = event.state === 'awaiting_approval' ? event.pendingApproval?.requestId : undefined
    m.underlying = undefined
    supersede(m)
    if (event.state === 'awaiting_approval' && event.pendingApproval && event.activeTaskId) {
      m.notified = { taskId: event.activeTaskId, requestId: event.pendingApproval.requestId }
    }
    if (!snapLive) m.idleAppliedAt = m.now
  }
  if (outcome === 'applied' || outcome === 'kept') {
    localLife(m)
    stamp(m)
  }
  m.cameBackOnline = false
  expireWildcard(m)

  const effects = r.fsm.dispatch(KEY, event)
  expect(notifications(effects), `${label}: a snapshot never notifies`).toHaveLength(0)
  const after = r.fsm.getState(KEY)

  // S1: an obsolete read changes nothing.
  if (outcome === 'obsolete') {
    expect(observe(after), `${label}: S1`).toEqual(observe(before))
    expect(r.fsm.getCatalogClock(KEY), `${label}: S1 (clock)`).toEqual(clockBefore)
  }
  // S2: a followed live chat does not drop on a non-live read.
  if (before && LIVE.has(before.phase) && !snapLive && before.source !== 'catalog') {
    expect(after?.phase, `${label}: S2`).toBe(before.phase)
  }
  // S3: a read that does not apply over a catalog badge does not promote it.
  if (outcome === 'dropped') {
    expect(after?.source, `${label}: S3`).toBe('catalog')
    expect(after?.phase, `${label}: S3 (phase)`).toBe(before?.phase)
  }
  // L1: the Host's idle lowers a catalog badge and its wildcard.
  if (
    outcome === 'applied' &&
    !snapLive &&
    before?.source === 'catalog' &&
    LIVE.has(before.phase)
  ) {
    expect(after?.phase, `${label}: L1`).toBe('idle')
    expect(
      after?.notified?.requestId === undefined && after?.notified,
      `${label}: L1 (wildcard)`
    ).toBeFalsy()
  }
  // L1b: a live read of the current epoch lands on a catalog badge.
  if (outcome === 'applied' && snapLive && before?.source === 'catalog') {
    expect(after?.phase, `${label}: L1b`).toBe(event.state)
  }
  assertAgrees(m, r, label)
}

/** The reference rule for one local event, followed by the real dispatch. */
function applyLocal(m: Model, r: Real, e: SessionFsmEvent, label: string) {
  let expectNotify = false
  switch (e.type) {
    case 'SEND_STARTED':
      Object.assign(m, {
        phase: 'sending',
        epoch: m.epoch + 1,
        task: e.taskId,
        card: undefined,
        underlying: undefined,
        decision: undefined,
        notified: undefined,
      })
      localLife(m)
      stamp(m)
      break
    case 'TASK_CREATED':
      Object.assign(m, { phase: 'processing', task: e.taskId, card: undefined })
      localLife(m)
      stamp(m)
      break
    case 'STREAM_SUSPENDED': {
      if (stale(m, e.taskId)) break
      const already =
        m.notified?.taskId === e.taskId &&
        (m.notified.requestId === undefined || m.notified.requestId === e.approval.requestId)
      if (!already || m.notified?.requestId === undefined) {
        m.notified = { taskId: e.taskId, requestId: e.approval.requestId }
      }
      expectNotify = !already
      Object.assign(m, {
        phase: 'awaiting_approval',
        task: e.taskId,
        card: e.approval.requestId,
        underlying: undefined,
      })
      supersede(m)
      localLife(m)
      stamp(m)
      break
    }
    case 'STREAM_RESUMED':
      if (stale(m, e.taskId)) break
      Object.assign(m, { phase: 'processing', task: e.taskId, card: undefined })
      supersede(m)
      localLife(m)
      stamp(m)
      break
    case 'STREAM_TERMINAL':
      if (stale(m, e.taskId)) break
      Object.assign(m, {
        phase: 'idle',
        task: undefined,
        card: undefined,
        underlying: undefined,
        decision: undefined,
        notified: undefined,
      })
      localLife(m)
      stamp(m)
      break
    case 'APPROVAL_DECIDED':
      m.decision = { requestId: e.requestId, card: m.card, superseded: false }
      Object.assign(m, { phase: 'processing', task: e.taskId, card: undefined })
      localLife(m)
      stamp(m)
      break
    case 'APPROVAL_DECISION_FAILED': {
      const d = m.decision
      localLife(m)
      if (!d || d.requestId !== e.requestId) {
        // Nothing to revert: the entry stays as it was, and none is created.
        seal(m)
        break
      }
      if (d.superseded) m.decision = undefined
      else Object.assign(m, { phase: 'awaiting_approval', card: d.card, decision: undefined })
      stamp(m)
      break
    }
    case 'WENT_OFFLINE':
      m.underlying =
        m.phase === 'offline'
          ? m.underlying
          : m.phase === 'sending'
            ? 'processing'
            : hostPhase(m.phase)
      m.phase = 'offline'
      stamp(m)
      break
    case 'BACK_ONLINE':
      m.phase = m.underlying ?? 'idle'
      m.underlying = undefined
      m.cameBackOnline = true
      stamp(m)
      break
    case 'CHAT_OPENED':
      // Changes nothing visible: the store keeps no entry for it.
      seal(m)
      break
    case 'RESET':
      Object.assign(m, initialEntry, { inMap: false })
      break
    case 'CHAT_DELETED':
      Object.assign(m, initialEntry, {
        inMap: false,
        lastLocalAt: null,
        lastSeq: 0,
        idleAppliedAt: null,
      })
      break
    default:
      throw new Error(`model: unhandled ${e.type}`)
  }
  expireWildcard(m)
  const effects = r.fsm.dispatch(KEY, e)
  const emitted = notifications(effects)
  stats.notifications += emitted.length
  expect(emitted, `${label} notifications`).toHaveLength(expectNotify ? 1 : 0)
  assertAgrees(m, r, label)
}

class LocalCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly event: SessionFsmEvent) {}
  check(m: Readonly<Model>) {
    // `online` only revives chats that went offline.
    return this.event.type !== 'BACK_ONLINE' || m.phase === 'offline'
  }
  async run(m: Model, r: Real) {
    // `online` dispatches only to chats offline at that tick; a reconcile step
    // may have landed since `check`.
    if (this.event.type === 'BACK_ONLINE' && m.phase !== 'offline') return
    if (this.event.type === 'RESET' && m.reconciling) {
      // A held Host (`hideHostAccess`) supersedes the chat's reconcile first,
      // which finishes it at once; its answer is then dropped.
      abandonReconcile(m)
      seal(m)
      r.fsm.dispatch(KEY, { type: 'RECONCILE_FINISHED' })
    }
    applyLocal(m, r, this.event, this.toString())
  }
  toString() {
    return `local(${JSON.stringify(this.event)})`
  }
}

function abandonReconcile(m: Model) {
  m.reconcileGeneration += 1
  m.reconciling = false
}

/** A send: SEND_STARTED, then TASK_CREATED once the POST returns. */
class SendCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly taskId: string) {}
  check() {
    return true
  }
  async run(m: Model, r: Real) {
    applyLocal(m, r, { type: 'SEND_STARTED', taskId: this.taskId }, `${this.toString()} started`)
    applyLocal(m, r, { type: 'TASK_CREATED', taskId: this.taskId }, `${this.toString()} created`)
  }
  toString() {
    return `send(${this.taskId})`
  }
}

/** What the Host answers a session read. */
type HostAnswer =
  | { kind: 'idle' }
  | { kind: 'live'; state: 'processing' | 'awaiting_approval'; task: string; request: string }
  | { kind: 'liveWithoutTask'; state: 'processing' | 'awaiting_approval' }
  | { kind: 'noState' }
  | { kind: 'network' }

function sessionRead(answer: Exclude<HostAnswer, { kind: 'network' }>) {
  switch (answer.kind) {
    case 'idle':
      return { state: 'idle' as const }
    case 'live':
      return {
        state: answer.state,
        activeTaskId: answer.task,
        pendingApproval:
          answer.state === 'awaiting_approval'
            ? { requestId: answer.request, displayName: 'shell.exec' }
            : undefined,
      }
    case 'liveWithoutTask':
      return { state: answer.state }
    case 'noState':
      return {}
  }
}

/**
 * A reconcile in three steps. The routing between the two branches and the
 * live branch's epoch check mirror `reconcileChat`'s `settle` and
 * `attachLiveTask`; the idle branch's snapshot is the real `settleIdleSnapshot`.
 */
class ReconcileCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly answer: HostAnswer) {}
  check(m: Readonly<Model>) {
    // `reconcileChat` is single-flight per chat.
    return !m.reconciling
  }
  async run(m: Model, r: Real) {
    const label = this.toString()
    // Step 1: the epoch is captured, then RECONCILE_STARTED seals the clock.
    const readEpoch = r.fsm.getState(KEY)?.epoch ?? 0
    expect(readEpoch, `${label}: captured epoch`).toBe(m.epoch)
    const generation = m.reconcileGeneration
    m.reconciling = true
    stamp(m)
    r.fsm.dispatch(KEY, { type: 'RECONCILE_STARTED' })
    assertAgrees(m, r, `${label} started`)

    const answer = () => {
      // Step 2: the Host answers, or the read fails and the chat goes offline.
      // An abandoned run answers nothing (`stillRelevant`).
      if (m.reconcileGeneration !== generation) return
      if (this.answer.kind === 'network') {
        stats.networkFailures += 1
        applyLocal(m, r, { type: 'WENT_OFFLINE' }, `${label} failed`)
        return
      }
      const resp = sessionRead(this.answer)
      const liveWithTask =
        (resp.state === 'processing' || resp.state === 'awaiting_approval') &&
        'activeTaskId' in resp &&
        !!resp.activeTaskId
      if (liveWithTask) {
        // attachLiveTask bails before dispatching once a send moved the epoch.
        if (m.epoch !== readEpoch) return
        applyHostSnapshot(
          m,
          r,
          { type: 'SERVER_SNAPSHOT', ...resp, snapshotEpoch: readEpoch } as SnapshotEvent,
          false,
          `${label} live`
        )
        return
      }
      applyHostSnapshot(
        m,
        r,
        settleIdleSnapshot(resp, readEpoch),
        this.answer.kind === 'idle',
        `${label} idle`
      )
    }
    const finish = () => {
      // Step 3: RECONCILE_FINISHED, after a gap other commands may fill. An
      // abandoned run already finished, or its scope is gone.
      if (m.reconcileGeneration !== generation) return
      seal(m)
      r.fsm.dispatch(KEY, { type: 'RECONCILE_FINISHED' })
      m.reconciling = false
      assertAgrees(m, r, `${label} finished`)
    }
    const guarded = (step: () => void) => async () => {
      try {
        step()
      } catch (error) {
        r.failures.push(error)
      }
    }
    r.scheduler.scheduleSequence([
      { label: `${label} answers`, builder: guarded(answer) },
      { label: `${label} finishes`, builder: guarded(finish) },
    ])
  }
  toString() {
    return `reconcile(${JSON.stringify(this.answer)})`
  }
}

/** A Host read without epoch or mark: the sidebar's `seedSessionSnapshots`. */
class SeedHostCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly answer: Exclude<HostAnswer, { kind: 'network' | 'noState' }>) {}
  check() {
    return true
  }
  async run(m: Model, r: Real) {
    const resp = sessionRead(this.answer)
    let dispatched: SnapshotEvent | undefined
    const spy: SessionFsmStore = {
      ...r.fsm,
      dispatch: (chatKey, event) => {
        if (event.type === 'SERVER_SNAPSHOT') dispatched = event
        return []
      },
    }
    seedSessionSnapshots(spy, AGENT, [{ chatId: CHAT, ...resp }])
    if (!dispatched) throw new Error('model: seedSessionSnapshots dispatched nothing')
    // The sidebar's read never carries the Host's idle mark.
    applyHostSnapshot(m, r, dispatched, false, this.toString())
  }
  toString() {
    return `seedHost(${JSON.stringify(this.answer)})`
  }
}

type PageRow = {
  state: 'idle' | 'processing' | 'awaiting_approval'
  task: string | null
  pending: boolean
}

/** Applies one page (fresh or replayed) to the model, then seeds it for real. */
function applyPage(m: Model, r: Real, page: Model['pages'][number], label: string) {
  const [item] = page.items
  if (!item) throw new Error('model: a page carries one row')
  const sourceBefore = m.source
  const phaseBefore = r.fsm.getState(KEY)?.phase ?? 'idle'
  let rule: 'refused' | 'live-approval' | 'general' = 'refused'

  const newer = page.issueSeq > Math.max(m.lastSeq, m.floor)
  const quiet = m.lastLocalAt === null || page.issuedAt - m.lastLocalAt >= CATALOG_LAG_GRACE_MS
  if (!newer) stats.seqRejected += 1
  else if (!quiet) stats.graceRejected += 1
  else {
    stats.pagesApplied += 1
    m.lastSeq = page.issueSeq
    const pageTask = item.activeTaskId
    if (
      item.pendingApproval &&
      m.phase === 'awaiting_approval' &&
      pageTask !== undefined &&
      pageTask === m.task
    ) {
      // The entry already awaits that task: phase, card, dedupe and source stay.
      rule = 'live-approval'
      if (m.card !== undefined) stats.liveCardKept += 1
    } else {
      // General rule (D-17): the catalog's phase replaces the entry's, also
      // downwards, and the entry becomes a catalog badge.
      rule = 'general'
      if (m.source !== 'catalog' && m.task !== undefined && pageTask === m.task) {
        stats.sameTaskMarkedCatalog += 1
      }
      const hadCard = m.card !== undefined
      if (m.notified && m.notified.requestId === undefined && m.notified.taskId !== pageTask) {
        m.notified = undefined
      }
      m.phase = item.pendingApproval ? 'awaiting_approval' : hostPhase(item.state)
      m.task = pageTask
      m.card = undefined
      m.underlying = undefined
      supersede(m)
      m.source = 'catalog'
      if (item.pendingApproval && pageTask !== undefined && !hadCard) {
        m.notified = { taskId: pageTask }
      }
      expireWildcard(m)
      // An idle row for a chat with no entry projects the same as no entry.
      if (!m.inMap && m.phase === 'idle' && !m.notified) {
        Object.assign(m, initialEntry)
      } else {
        m.inMap = true
      }
    }
  }
  seedCatalogSnapshots(r.fsm, page.items, page)
  assertAgrees(m, r, label)
  const observedSource = r.fsm.getState(KEY)?.source
  if (rule === 'general' && r.fsm.getState(KEY)) {
    expect(observedSource, `${label}: a general-rule page marks the entry catalog`).toBe('catalog')
  } else if (rule === 'live-approval') {
    expect(observedSource, `${label}: a live approval keeps its source`).toBe(sourceBefore)
  }
  // S6: within the grace an applied idle sealed, no page moves the entry.
  if (m.idleAppliedAt !== null && page.issuedAt - m.idleAppliedAt < CATALOG_LAG_GRACE_MS) {
    stats.graceProtectedIdle += 1
    expect(r.fsm.getState(KEY)?.phase ?? 'idle', `${label}: S6`).toBe(phaseBefore)
  }
}

class PageCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly row: PageRow) {}
  check() {
    return true
  }
  async run(m: Model, r: Real) {
    m.issued += 1
    r.clock.seq = m.issued
    const { items } = buildSessionCatalogPage(
      [
        dbRow(AGENT, CHAT, m.now, {
          state: this.row.state,
          activeTaskId: this.row.task,
          pendingApproval: this.row.pending,
        }),
      ],
      { userId: CATALOG_USER_ID, teamId: null, agent: null, limit: 1 }
    )
    const page = { items, issueSeq: m.issued, issuedAt: m.now }
    m.pages.push(page)
    applyPage(m, r, page, this.toString())
  }
  toString() {
    return `page(${JSON.stringify(this.row)})`
  }
}

/**
 * The chat is torn down and the catalog shows a new incarnation of it: a read
 * already in flight carries the old incarnation's epoch (α17).
 */
class ReincarnateCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly row: PageRow) {}
  check() {
    return true
  }
  async run(m: Model, r: Real) {
    applyLocal(m, r, { type: 'CHAT_DELETED' }, `${this.toString()} deleted`)
    await new PageCommand(this.row).run(m, r)
  }
  toString() {
    return `reincarnate(${JSON.stringify(this.row)})`
  }
}

/** A page requested earlier that resolves only now. */
class ReplayCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly back: number) {}
  check(m: Readonly<Model>) {
    return m.pages.length > 0
  }
  async run(m: Model, r: Real) {
    const page = m.pages[Math.max(0, m.pages.length - 1 - this.back)]
    if (!page) throw new Error('model: replay needs an issued page')
    applyPage(m, r, page, this.toString())
  }
  toString() {
    return `replay(${this.back})`
  }
}

class AdvanceCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly ms: number) {}
  check() {
    return true
  }
  async run(m: Model, r: Real) {
    m.now += this.ms
    r.clock.now = m.now
  }
  toString() {
    return `advance(${this.ms / 1000}s)`
  }
}

/** A new authority scope: entries and bookkeeping go, earlier pages are refused. */
class ScopeResetCommand implements fc.AsyncCommand<Model, Real> {
  check() {
    return true
  }
  async run(m: Model, r: Real) {
    // `fsm.reset()` goes with `reconcileChat.reset()`: the in-flight run is dropped.
    if (m.reconciling) abandonReconcile(m)
    Object.assign(m, initialEntry, {
      inMap: false,
      lastLocalAt: null,
      lastSeq: 0,
      floor: m.issued,
      idleAppliedAt: null,
    })
    r.fsm.reset()
    assertAgrees(m, r, this.toString())
  }
  toString() {
    return 'scopeReset'
  }
}

const task = fc.constantFrom(...TASKS)
const request = fc.constantFrom(...REQUESTS)
const liveState = fc.constantFrom('processing' as const, 'awaiting_approval' as const)

const localEvent: fc.Arbitrary<SessionFsmEvent> = fc.oneof(
  fc.constant({ type: 'SEND_STARTED' as const }),
  task.map(taskId => ({ type: 'TASK_CREATED' as const, taskId })),
  fc.tuple(task, request).map(([taskId, requestId]) => ({
    type: 'STREAM_SUSPENDED' as const,
    taskId,
    approval: { requestId, displayName: 'shell.exec' },
  })),
  task.map(taskId => ({ type: 'STREAM_RESUMED' as const, taskId })),
  task.map(taskId => ({ type: 'STREAM_TERMINAL' as const, taskId, status: 'completed' as const })),
  fc.tuple(task, request).map(([taskId, requestId]) => ({
    type: 'APPROVAL_DECIDED' as const,
    taskId,
    requestId,
    decision: 'approve' as const,
  })),
  fc.tuple(task, request).map(([taskId, requestId]) => ({
    type: 'APPROVAL_DECISION_FAILED' as const,
    taskId,
    requestId,
  })),
  fc.constant({ type: 'WENT_OFFLINE' as const }),
  fc.constant({ type: 'BACK_ONLINE' as const }),
  fc.constant({ type: 'CHAT_OPENED' as const }),
  fc.constant({ type: 'RESET' as const }),
  fc.constant({ type: 'CHAT_DELETED' as const })
)

const hostAnswer: fc.Arbitrary<HostAnswer> = fc.oneof(
  fc.constant<HostAnswer>({ kind: 'idle' }),
  fc.constant<HostAnswer>({ kind: 'idle' }),
  fc
    .tuple(liveState, task, request)
    .map<HostAnswer>(([state, t, req]) => ({ kind: 'live', state, task: t, request: req })),
  liveState.map<HostAnswer>(state => ({ kind: 'liveWithoutTask', state })),
  fc.constant<HostAnswer>({ kind: 'noState' }),
  fc.constant<HostAnswer>({ kind: 'network' })
)

const seedAnswer = hostAnswer.filter(
  (a): a is Exclude<HostAnswer, { kind: 'network' | 'noState' }> =>
    a.kind !== 'network' && a.kind !== 'noState'
)

const pageRow: fc.Arbitrary<PageRow> = fc.oneof(
  fc.constant<PageRow>({ state: 'idle', task: null, pending: false }),
  task.map<PageRow>(t => ({ state: 'processing', task: t, pending: false })),
  task.map<PageRow>(t => ({ state: 'awaiting_approval', task: t, pending: true })),
  // An approval the catalog reports without its task arms no dedupe.
  fc.constant<PageRow>({ state: 'awaiting_approval', task: null, pending: true })
)

const commands = fc.commands<Model, Real, false>(
  [
    localEvent.map(event => new LocalCommand(event)),
    task.map(taskId => new SendCommand(taskId)),
    task.map(taskId => new SendCommand(taskId)),
    // A card this device follows, for the live-approval exception of a page.
    fc.tuple(task, request).map(
      ([taskId, requestId]) =>
        new LocalCommand({
          type: 'STREAM_SUSPENDED',
          taskId,
          approval: { requestId, displayName: 'shell.exec' },
        })
    ),
    // Weighted: connectivity and deletion inside a reconcile's gap reach α14 and α17.
    fc.constant(new LocalCommand({ type: 'WENT_OFFLINE' })),
    fc.constant(new LocalCommand({ type: 'BACK_ONLINE' })),
    fc.constant(new LocalCommand({ type: 'CHAT_DELETED' })),
    pageRow.filter(row => row.state !== 'idle').map(row => new ReincarnateCommand(row)),
    pageRow.map(row => new PageCommand(row)),
    pageRow.map(row => new PageCommand(row)),
    hostAnswer.map(answer => new ReconcileCommand(answer)),
    hostAnswer.map(answer => new ReconcileCommand(answer)),
    seedAnswer.map(answer => new SeedHostCommand(answer)),
    fc.nat({ max: 3 }).map(back => new ReplayCommand(back)),
    fc
      .constantFrom(30_000, 2 * MIN, CATALOG_LAG_GRACE_MS - 1, CATALOG_LAG_GRACE_MS, 6 * MIN)
      .map(ms => new AdvanceCommand(ms)),
    // Past the outbox grace, so a page can land on a card this device follows.
    fc.constant(new AdvanceCommand(6 * MIN)),
    fc.constant(new ScopeResetCommand()),
  ],
  { maxCommands: 50, size: 'max' }
)

describe('CATALOG_SNAPSHOT and the Host read — reference model', () => {
  it('agrees with the store for interleaved pages, local events and three-step reconciles', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), commands, async (scheduler, cmds) => {
        const clock = { now: T0, seq: 0 }
        const fsm = createSessionFsmStore({
          now: () => clock.now,
          currentCatalogSequence: () => clock.seq,
        })
        const real: Real = { fsm, clock, scheduler, failures: [] }
        const model = freshModel()
        await fc.scheduledModelRun(scheduler, () => ({ model, real }), cmds)
        if (real.failures.length > 0) throw real.failures[0]
        // At rest: no reconcile left half-way, and the model still agrees.
        expect(model.reconciling, 'at rest').toBe(false)
        assertAgrees(model, real, 'at rest')
      }),
      {
        numRuns: 3_000,
        ...(process.env.FC_SEED
          ? { seed: Number(process.env.FC_SEED), path: process.env.FC_PATH }
          : {}),
      }
    )
  })

  // Every rule above must have been exercised, or the agreement proves little.
  afterAll(() => {
    process.stdout.write(`[catalog-fsm-model] ${JSON.stringify(stats)}\n`)
    if (process.env.FC_SEED) return
    for (const [rule, hits] of Object.entries(stats)) expect(hits, rule).toBeGreaterThan(0)
  })
})
