import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import fc from 'fast-check'
import { buildSessionCatalogPage } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import {
  CATALOG_USER_ID,
  dbRow,
  suspendedHostRow,
} from '@lib/__tests__/__fixtures__/catalogFeedPages'
import { RpcProxyClient } from '../../../../../src/rpcProxyClient'
import type { ApprovalDecisionResult } from '../../../../../src/types'
import type { ApprovalNotificationState } from '../../../uiTypes'
import {
  type ApprovalDecisionTarget,
  type DecideApprovalDeps,
  decideApproval,
  resolveConnectResumeTargets,
} from '../approvalDecision'
import {
  type SessionFsmEffect,
  type SessionFsmEvent,
  type SessionFsmState,
  type SessionFsmStore,
  createSessionFsmStore,
  seedCatalogSnapshots,
  settleIdleSnapshot,
} from '../sessionFsm'
import { nextApprovalState } from '../useNotificationsController'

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
 * - a page past the grace that shows the task of a card this device holds as
 *   live without an approval changes nothing, is not applied, and asks for a
 *   Host read: the catalog never lists a helper's card, so only the live
 *   session can drop it;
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
 *   and lapses when the entry leaves `awaiting_approval`;
 * - a page's connect stands only while the entry awaits that same task with
 *   no local descriptor; a page of the same task replaces it unless a local
 *   descriptor holds, and a page naming another request than that descriptor
 *   is newer than it;
 * - a decision (bell, OS, card, connect completion) is sent when the entry
 *   awaits that request by its descriptor, when a completion matches the
 *   page's connect, or when the entry awaits with no descriptor, no connect
 *   and no decision in flight; only the first two dispatch. The Host applies
 *   a request once; the notification ends on the decision it applied for
 *   this device, else neutral if it refused one, else stays open (S8).
 *
 * Host snapshots are built the way the controller builds them: the idle branch
 * with the real `settleIdleSnapshot`. Every Host read carries the epoch its
 * reconcile captured; no producer here reads the Host without one. Pages are
 * encoded by the contract's producer. Replay with `FC_SEED` (and `FC_PATH`).
 */

const AGENT = 'agent-a'
const CHAT = 'chat-1'
const KEY = makeTaskKey(AGENT, CHAT)
const T0 = Date.UTC(2026, 11, 8, 12)
const MIN = 60_000
const TASKS = ['t1', 't2'] as const
const REQUESTS = ['r1', 'r2'] as const
const SERVER = 'monday'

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
  decision:
    | {
        requestId: string
        card: string | undefined
        connect: Connect | undefined
        superseded: boolean
      }
    | undefined
  /** The connect a catalog page named, for an entry with no local descriptor. */
  connect: Connect | undefined
}

type Connect = { request: string; task: string }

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

/** The fake Host's approvals and this device's notifications, by `task/request`. */
interface Approvals {
  /** Requests the Host already applied a decision to. */
  applied: Set<string>
  /** What the Host applied for this device's decisions (ok or 5c). */
  appliedHere: Map<string, 'approved' | 'denied'>
  /** Requests this device got `already_decided` for. */
  refusedHere: Set<string>
  /** The notification's state, through the real resolver. */
  labels: Map<string, ApprovalNotificationState>
  /** Decisions still waiting for their answer. */
  inFlight: Set<Promise<unknown>>
}

interface Real {
  fsm: SessionFsmStore
  clock: { now: number; seq: number }
  scheduler: fc.Scheduler
  failures: unknown[]
  approvals: Approvals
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
  connect: undefined,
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
  cardReread: 0,
  graceRejected: 0,
  seqRejected: 0,
  notifications: 0,
  hostIdleLoweredCatalog: 0,
  catalogDroppedNoMark: 0,
  catalogDroppedOtherEpoch: 0,
  hostLiveOnCatalog: 0,
  localKeptAgainstIdle: 0,
  readBeforeSendDropped: 0,
  idleOverOffline: 0,
  idleAfterBackOnline: 0,
  networkFailures: 0,
  graceProtectedIdle: 0,
  connectsSeeded: 0,
  connectsReplaced: 0,
  decidedByDescriptor: 0,
  decidedByConnect: 0,
  sentWithoutData: 0,
  refused: 0,
  noEntrySent: 0,
  neutralResolved: 0,
  decisionKeptOverNeutral: 0,
  decisionOverNeutral: 0,
  failedReverted: 0,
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

/** A page's connect stands only for the approval the page saw (#1899). */
function normalizeConnect(m: Entry) {
  const c = m.connect
  if (!c) return
  if (underlyingPhase(m) !== 'awaiting_approval' || m.card !== undefined || c.task !== m.task) {
    m.connect = undefined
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
          connect: connectOf(entry.decision.catalogConnect),
          superseded: entry.decision.superseded,
        }
      : undefined,
    connect: connectOf(entry?.catalogConnect),
  }
}

function connectOf(c: SessionFsmState['catalogConnect']): Connect | undefined {
  if (!c) return undefined
  expect(c.mcpServerName, 'model: one connect server').toBe(SERVER)
  return { request: c.requestId, task: c.taskId }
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
    connect: m.connect,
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
 * invariant predicates that do not depend on the model (S1, S2, S3, L1, L1b).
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
        if (!current) stats.catalogDroppedOtherEpoch += 1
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
  normalizeConnect(m)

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
  const expectNotify = modelLocal(m, e)
  const effects = r.fsm.dispatch(KEY, e)
  const emitted = notifications(effects)
  stats.notifications += emitted.length
  expect(emitted, `${label} notifications`).toHaveLength(expectNotify ? 1 : 0)
  assertAgrees(m, r, label)
}

/** The reference rule for one local event; whether it must notify. */
function modelLocal(m: Model, e: SessionFsmEvent): boolean {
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
      m.decision = { requestId: e.requestId, card: m.card, connect: m.connect, superseded: false }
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
      else {
        stats.failedReverted += 1
        Object.assign(m, {
          phase: 'awaiting_approval',
          card: d.card,
          connect: d.connect,
          decision: undefined,
        })
      }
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
  normalizeConnect(m)
  return expectNotify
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

type PageRow = {
  state: 'idle' | 'processing' | 'awaiting_approval'
  task: string | null
  pending: boolean
  /** The request a `connect_required` approval waits on (awaiting with a task only). */
  connect?: string
}

/** Applies one page (fresh or replayed) to the model, then seeds it for real. */
function applyPage(m: Model, r: Real, page: Model['pages'][number], label: string) {
  const [item] = page.items
  if (!item) throw new Error('model: a page carries one row')
  const sourceBefore = m.source
  const phaseBefore = r.fsm.getState(KEY)?.phase ?? 'idle'
  let rule: 'refused' | 'live-approval' | 'reread' | 'general' = 'refused'

  const newer = page.issueSeq > Math.max(m.lastSeq, m.floor)
  const quiet = m.lastLocalAt === null || page.issuedAt - m.lastLocalAt >= CATALOG_LAG_GRACE_MS
  const cardUnlisted =
    !item.pendingApproval &&
    m.phase === 'awaiting_approval' &&
    m.card !== undefined &&
    item.activeTaskId !== undefined &&
    item.activeTaskId === m.task &&
    hostPhase(item.state) !== 'idle'
  if (!newer) stats.seqRejected += 1
  else if (!quiet) stats.graceRejected += 1
  else if (cardUnlisted) {
    // The card, its task, its dedupe, its source and the last page applied stay.
    rule = 'reread'
    stats.cardReread += 1
  } else {
    stats.pagesApplied += 1
    m.lastSeq = page.issueSeq
    const pageTask = item.activeTaskId
    const pageConnect: Connect | undefined =
      item.pendingConnect && pageTask !== undefined
        ? { request: item.pendingConnect.requestId, task: pageTask }
        : undefined
    if (pageConnect) stats.connectsSeeded += 1
    // A page that passed the grace and names another request than the local
    // descriptor is newer than it.
    const staleCard =
      m.card !== undefined &&
      item.pendingConnect !== undefined &&
      item.pendingConnect.requestId !== m.card
    if (
      item.pendingApproval &&
      m.phase === 'awaiting_approval' &&
      pageTask !== undefined &&
      pageTask === m.task &&
      !staleCard
    ) {
      // The entry already awaits that task: phase, card, dedupe and source stay.
      rule = 'live-approval'
      if (m.card !== undefined) stats.liveCardKept += 1
      else {
        if (m.connect && pageConnect?.request !== m.connect.request) stats.connectsReplaced += 1
        m.connect = pageConnect
        normalizeConnect(m)
      }
    } else {
      // General rule: the catalog's phase replaces the entry's, also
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
      m.connect = item.pendingApproval ? pageConnect : undefined
      if (item.pendingApproval && pageTask !== undefined && !hadCard) {
        m.notified = { taskId: pageTask }
      }
      expireWildcard(m)
      normalizeConnect(m)
      // An idle row for a chat with no entry projects the same as no entry.
      if (!m.inMap && m.phase === 'idle' && !m.notified) {
        Object.assign(m, initialEntry)
      } else {
        m.inMap = true
      }
    }
  }
  const effects: SessionFsmEffect[] = []
  seedCatalogSnapshots(r.fsm, page.items, page, (_chatKey, emitted) => effects.push(...emitted))
  assertAgrees(m, r, label)
  // Only a page that leaves a card it does not list asks for the Host read.
  expect(effects, `${label}: effects`).toEqual(
    rule === 'reread' ? [expect.objectContaining({ type: 'schedule_reconcile' })] : []
  )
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
    // A connect crosses the outbox contract, as the Host's row does.
    const row =
      this.row.connect !== undefined && this.row.task !== null
        ? suspendedHostRow(AGENT, CHAT, m.now, {
            activeTaskId: this.row.task,
            pendingConnect: { mcpServerName: SERVER, requestId: this.row.connect },
          })
        : dbRow(AGENT, CHAT, m.now, {
            state: this.row.state,
            activeTaskId: this.row.task,
            pendingApproval: this.row.pending,
          })
    const { items } = buildSessionCatalogPage([row], {
      userId: CATALOG_USER_ID,
      teamId: null,
      agent: null,
      limit: 1,
    })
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

// ─── Decisions (#1899) ────────────────────────────────────────────────────────

type Surface = 'inapp_bell' | 'desktop_notification' | 'in_chat' | 'connect_completed'
/**
 * How the Host treats the RPC: it applies it (a deny may apply without being
 * saved), refuses it as malformed, or the network fails.
 */
type HostMode = 'apply' | 'applyNotSaved' | 'fail' | 'network'

/** The Host's answers, through the real RPC client (filled before the run). */
const hostAnswers = {} as {
  ok: ApprovalDecisionResult
  alreadyDecided: ApprovalDecisionResult
  notSaved: ApprovalDecisionResult
  failed: ApprovalDecisionResult
  network: Error
}

async function throughRpcClient(response: Response): Promise<ApprovalDecisionResult> {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
  try {
    return await new RpcProxyClient().approveToolCall('rpc-token', AGENT, 'task', 'request')
  } finally {
    fetchMock.mockRestore()
  }
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

async function produceHostAnswers() {
  hostAnswers.ok = await throughRpcClient(json({ success: true }))
  hostAnswers.alreadyDecided = await throughRpcClient(
    json({ success: false, error: 'No pending approval for request r1' })
  )
  hostAnswers.notSaved = await throughRpcClient(
    json({
      success: false,
      code: 'denial_not_saved',
      error: 'The tool call was cancelled, but the denial could not be saved.',
    })
  )
  hostAnswers.failed = await throughRpcClient(
    json({ success: false, error: 'Agent not initialized' })
  )
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response('upstream failed', { status: 502 }))
  try {
    await new RpcProxyClient().approveToolCall('rpc-token', AGENT, 'task', 'request')
    throw new Error('model: the RPC client accepted a 502')
  } catch (error) {
    hostAnswers.network = error as Error
  } finally {
    fetchMock.mockRestore()
  }
}

/** Step 1 as the design states it, over the model entry. */
function expectedStep1(
  m: Readonly<Model>,
  t: ApprovalDecisionTarget
): 'no-entry' | 'decide' | 'rpc-only' | 'refuse' {
  if (!m.inMap) return 'no-entry'
  if (m.decision && !m.decision.superseded) return 'refuse'
  if (m.phase !== 'awaiting_approval') return 'refuse'
  if (m.card !== undefined) return m.card === t.requestId ? 'decide' : 'refuse'
  if (t.source === 'connect_completed') {
    return m.connect?.request === t.requestId && m.connect.task === t.taskId ? 'decide' : 'refuse'
  }
  return m.connect ? 'refuse' : 'rpc-only'
}

/**
 * One decision through the real `decideApproval`. The Host applies the RPC
 * when it receives it; its answer reaches this device when the scheduler says.
 */
class DecideCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly surface: Surface,
    readonly taskId: string,
    readonly requestId: string,
    readonly decision: 'approve' | 'deny',
    readonly mode: HostMode
  ) {}
  check() {
    return true
  }
  target(r: Real): ApprovalDecisionTarget | null {
    if (this.surface === 'connect_completed') {
      // The real completion's targets; a stale one replays an older completion.
      const [live] = resolveConnectResumeTargets(r.fsm.getSnapshot(), SERVER)
      return (
        live ?? {
          agentRef: AGENT,
          chatId: CHAT,
          taskId: this.taskId,
          requestId: this.requestId,
          decision: 'approve',
          source: 'connect_completed',
        }
      )
    }
    return {
      agentRef: AGENT,
      chatId: CHAT,
      taskId: this.taskId,
      requestId: this.requestId,
      decision: this.decision,
      source: this.surface,
    }
  }
  async run(m: Model, r: Real) {
    const label = this.toString()
    const t = this.target(r)
    if (!t) return
    const key = `${t.taskId}/${t.requestId}`
    // The bell offers no decision once its notification resolved (`decideFromBell`).
    if (t.source === 'inapp_bell' && r.approvals.labels.has(key)) return
    const step1 = expectedStep1(m, t)
    const byConnect = t.source === 'connect_completed' && m.card === undefined
    const sent: string[] = []
    const reconciles: string[] = []
    const dispatched: string[] = []
    const host = (target: ApprovalDecisionTarget) => {
      sent.push(target.decision)
      // Applied on receipt, answered when released.
      let answer: ApprovalDecisionResult | Error
      if (this.mode === 'network') answer = hostAnswers.network
      else if (this.mode === 'fail') answer = hostAnswers.failed
      else if (r.approvals.applied.has(key)) answer = hostAnswers.alreadyDecided
      else {
        r.approvals.applied.add(key)
        answer =
          this.mode === 'applyNotSaved' && target.decision === 'deny'
            ? hostAnswers.notSaved
            : hostAnswers.ok
      }
      return r.scheduler.schedule(Promise.resolve(), `${label} answered`).then(() => {
        if (answer instanceof Error) throw answer
        if (answer === hostAnswers.alreadyDecided) r.approvals.refusedHere.add(key)
        else if (answer === hostAnswers.ok || answer === hostAnswers.notSaved) {
          r.approvals.appliedHere.set(key, target.decision === 'approve' ? 'approved' : 'denied')
        }
        return answer
      })
    }
    // The store as `decideApproval` sees it: the model follows each dispatch.
    const fsm: SessionFsmStore = {
      ...r.fsm,
      dispatch: (chatKey, event) => {
        dispatched.push(event.type)
        modelLocal(m, event)
        const effects = r.fsm.dispatch(chatKey, event)
        assertAgrees(m, r, `${label} ${event.type}`)
        return effects
      },
    }
    const deps: DecideApprovalDeps = {
      fsm,
      approve: host,
      deny: host,
      reconcile: (_chatKey, reason) => {
        reconciles.push(reason)
      },
      resolveApprovalNotification: ({ taskId, requestId, state }) => {
        const k = `${taskId}/${requestId}`
        const before = r.approvals.labels.get(k)
        const after = nextApprovalState(before, state)
        if (state === 'already_decided' && after === 'already_decided') stats.neutralResolved += 1
        if (state === 'already_decided' && before && before !== after) {
          throw new Error('model: the resolver lost a decision')
        }
        if (state === 'already_decided' && (before === 'approved' || before === 'denied')) {
          stats.decisionKeptOverNeutral += 1
        }
        if (state !== 'already_decided' && before === 'already_decided') {
          stats.decisionOverNeutral += 1
        }
        r.approvals.labels.set(k, after)
      },
      pushToast: () => undefined,
    }
    const settled = decideApproval(deps, t)
    // Step 1 ran synchronously: L2/S4 (RPCs) and S5 (dispatches).
    const sends = step1 === 'refuse' ? 0 : 1
    expect(sent, `${label}: RPCs for ${step1}`).toHaveLength(sends)
    expect(dispatched, `${label}: dispatches for ${step1}`).toEqual(
      step1 === 'decide' ? ['APPROVAL_DECIDED'] : []
    )
    stats[
      step1 === 'refuse'
        ? 'refused'
        : step1 === 'no-entry'
          ? 'noEntrySent'
          : step1 === 'rpc-only'
            ? 'sentWithoutData'
            : byConnect
              ? 'decidedByConnect'
              : 'decidedByDescriptor'
    ] += 1
    const tracked = settled
      .then(outcome => {
        if (step1 === 'refuse') expect(outcome, `${label}: refused`).toBe('not_awaiting')
        // K2: a decision that reached the Host asks for one reconcile.
        if (sends === 1) expect(reconciles, `${label}: K2 reconciles`).toHaveLength(1)
        // A failure reverts only what this decision dispatched.
        if (step1 !== 'decide') {
          expect(dispatched, `${label}: no revert without a dispatch`).toEqual([])
        }
      })
      .catch(error => {
        r.failures.push(error)
      })
    r.approvals.inFlight.add(tracked)
    void tracked.finally(() => r.approvals.inFlight.delete(tracked))
  }
  toString() {
    return `decide(${this.surface} ${this.decision} ${this.taskId}/${this.requestId} ${this.mode})`
  }
}

/** The bell and the OS notification decide the same request in one tick (β13). */
class BothSurfacesCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly taskId: string,
    readonly requestId: string,
    readonly decision: 'approve' | 'deny'
  ) {}
  check() {
    return true
  }
  async run(m: Model, r: Real) {
    for (const surface of ['inapp_bell', 'desktop_notification'] as const) {
      await new DecideCommand(surface, this.taskId, this.requestId, this.decision, 'apply').run(
        m,
        r
      )
    }
  }
  toString() {
    return `bothSurfaces(${this.decision} ${this.taskId}/${this.requestId})`
  }
}

/** Another device decides a request: the Host answers this one `already_decided`. */
class DecidedElsewhereCommand implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly taskId: string,
    readonly requestId: string
  ) {}
  check() {
    return true
  }
  async run(_m: Model, r: Real) {
    r.approvals.applied.add(`${this.taskId}/${this.requestId}`)
  }
  toString() {
    return `decidedElsewhere(${this.taskId}/${this.requestId})`
  }
}

/**
 * S8 at rest: a notification shows the decision the Host applied for this
 * device, else neutral if the Host refused one, else stays open.
 */
function assertNotifications(r: Real) {
  const keys = new Set([
    ...r.approvals.labels.keys(),
    ...r.approvals.appliedHere.keys(),
    ...r.approvals.refusedHere,
  ])
  for (const k of keys) {
    const expected =
      r.approvals.appliedHere.get(k) ??
      (r.approvals.refusedHere.has(k) ? ('already_decided' as const) : undefined)
    expect(r.approvals.labels.get(k), `S8 ${k}`).toBe(expected)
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

const pageRow: fc.Arbitrary<PageRow> = fc.oneof(
  fc.constant<PageRow>({ state: 'idle', task: null, pending: false }),
  task.map<PageRow>(t => ({ state: 'processing', task: t, pending: false })),
  task.map<PageRow>(t => ({ state: 'awaiting_approval', task: t, pending: true })),
  fc.tuple(task, request).map<PageRow>(([t, req]) => ({
    state: 'awaiting_approval',
    task: t,
    pending: true,
    connect: req,
  })),
  // An approval the catalog reports without its task arms no dedupe.
  fc.constant<PageRow>({ state: 'awaiting_approval', task: null, pending: true })
)

const surface = fc.constantFrom<Surface>(
  'inapp_bell',
  'desktop_notification',
  'in_chat',
  'connect_completed'
)
const hostMode = fc.constantFrom<HostMode>('apply', 'apply', 'applyNotSaved', 'fail', 'network')

const commands = fc.commands<Model, Real, false>(
  [
    fc
      .tuple(surface, task, request, fc.constantFrom('approve' as const, 'deny' as const), hostMode)
      .map(([s, t, req, d, mode]) => new DecideCommand(s, t, req, d, mode)),
    fc
      .tuple(surface, task, request, fc.constantFrom('approve' as const, 'deny' as const), hostMode)
      .map(([s, t, req, d, mode]) => new DecideCommand(s, t, req, d, mode)),
    fc.tuple(task, request).map(([t, req]) => new DecidedElsewhereCommand(t, req)),
    fc
      .tuple(task, request, fc.constantFrom('approve' as const, 'deny' as const))
      .map(([t, req, d]) => new BothSurfacesCommand(t, req, d)),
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
    // Weighted: how the catalog lists a helper's open card (its task live, no
    // approval), so a page reaches a card this device follows (re-read rule).
    task.map(t => new PageCommand({ state: 'processing', task: t, pending: false })),
    hostAnswer.map(answer => new ReconcileCommand(answer)),
    hostAnswer.map(answer => new ReconcileCommand(answer)),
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

describe('CATALOG_SNAPSHOT, the Host read and decisions — reference model', () => {
  beforeAll(produceHostAnswers)

  it('agrees with the store for interleaved pages, local events and three-step reconciles', async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), commands, async (scheduler, cmds) => {
        const clock = { now: T0, seq: 0 }
        const fsm = createSessionFsmStore({
          now: () => clock.now,
          currentCatalogSequence: () => clock.seq,
        })
        const real: Real = {
          fsm,
          clock,
          scheduler,
          failures: [],
          approvals: {
            applied: new Set(),
            appliedHere: new Map(),
            refusedHere: new Set(),
            labels: new Map(),
            inFlight: new Set(),
          },
        }
        const model = freshModel()
        await fc.scheduledModelRun(scheduler, () => ({ model, real }), cmds)
        // Decisions whose answer the run released: let their continuations land.
        while (real.approvals.inFlight.size > 0) {
          await scheduler.waitAll()
          await Promise.all([...real.approvals.inFlight])
        }
        if (real.failures.length > 0) throw real.failures[0]
        assertNotifications(real)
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
