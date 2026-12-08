import { afterAll, describe, expect, it } from 'vitest'
import { makeTaskKey } from '@contexts/AgentTaskTrackerContext'
import fc from 'fast-check'
import { buildSessionCatalogPage } from '@clerum/session-catalog-contract'
import { CATALOG_LAG_GRACE_MS } from '@constants/sessionCatalog'
import { CATALOG_USER_ID, dbRow } from '@lib/__tests__/__fixtures__/catalogFeedPages'
import {
  type SessionFsmEffect,
  type SessionFsmEvent,
  type SessionFsmStore,
  createSessionFsmStore,
  seedCatalogSnapshots,
} from '../sessionFsm'

/**
 * One chat's entry driven by interleaved local events and catalog pages, through
 * the real store, against a reference model written from the catalog rules:
 *
 * - a page lands only when its sequence is above the last one applied and the
 *   scope floor, and no local event falls within the outbox grace before it;
 * - a landed page replaces the phase, except a pending approval of the task the
 *   entry is already awaiting, which keeps its card and its dedupe;
 * - `source` is `catalog` only when a page set the entry and that page was not
 *   about the task this device follows; every local life event hands it back;
 * - an approval notifies once per request; a badge dedupe stands for one task
 *   and lapses when the entry leaves `awaiting_approval`.
 *
 * Out of scope: `WENT_OFFLINE`/`BACK_ONLINE`. A page over an offline entry
 * replaces it and drops its card (accepted trade-off), which this model does not
 * describe; scenario tests own the offline paths.
 *
 * Pages are encoded by the contract's producer. Replay with `FC_SEED`.
 */

const AGENT = 'agent-a'
const CHAT = 'chat-1'
const KEY = makeTaskKey(AGENT, CHAT)
const T0 = Date.UTC(2026, 11, 8, 12)
const MIN = 60_000
const TASKS = ['t1', 't2'] as const
const REQUESTS = ['r1', 'r2'] as const

type Phase = 'idle' | 'sending' | 'processing' | 'awaiting_approval'

type CatalogSessionItem = Parameters<typeof seedCatalogSnapshots>[1][number]

interface Model {
  now: number
  issued: number
  floor: number
  lastLocalAt: number | null
  lastSeq: number
  inMap: boolean
  phase: Phase
  task: string | undefined
  card: string | undefined
  source: 'catalog' | 'local' | undefined
  notified: { taskId: string; requestId?: string } | undefined
  pages: { items: CatalogSessionItem[]; issueSeq: number; issuedAt: number }[]
}

interface Real {
  fsm: SessionFsmStore
  clock: { now: number; seq: number }
}

const initialEntry = {
  phase: 'idle' as Phase,
  task: undefined,
  card: undefined,
  source: undefined,
  notified: undefined,
}

function freshModel(): Model {
  return {
    now: T0,
    issued: 0,
    floor: 0,
    lastLocalAt: null,
    lastSeq: 0,
    inMap: false,
    ...initialEntry,
    pages: [],
  }
}

const stats = {
  pagesApplied: 0,
  sameTaskKeptLocal: 0,
  liveCardKept: 0,
  graceRejected: 0,
  seqRejected: 0,
  notifications: 0,
}

/** The wildcard dedupe lapses once the entry is no longer awaiting. */
function expireWildcard(m: Model) {
  if (m.notified && m.notified.requestId === undefined && m.phase !== 'awaiting_approval') {
    m.notified = undefined
  }
}

function localLife(m: Model) {
  if (m.source === 'catalog') m.source = 'local'
}

function stamp(m: Model) {
  m.lastLocalAt = m.now
  m.inMap = true
}

function stale(m: Model, taskId: string) {
  return m.task !== undefined && taskId !== m.task
}

function assertAgrees(m: Model, r: Real, label: string) {
  const entry = r.fsm.getState(KEY)
  const observed = {
    phase: entry?.phase ?? 'idle',
    task: entry?.activeTaskId,
    card: entry?.pendingApproval?.requestId,
    source: entry?.source,
    notified: entry?.notified
      ? { taskId: entry.notified.taskId, requestId: entry.notified.requestId }
      : undefined,
  }
  const expected = {
    phase: m.phase,
    task: m.task,
    card: m.card,
    source: m.source,
    notified: m.notified
      ? { taskId: m.notified.taskId, requestId: m.notified.requestId }
      : undefined,
  }
  expect(observed, label).toEqual(expected)
  const clock = r.fsm.getCatalogClock(KEY)
  expect(clock, `${label} (clock)`).toEqual({
    lastLocalEventAt: m.lastLocalAt,
    lastCatalogSeq: m.lastSeq,
  })
}

function notifications(effects: SessionFsmEffect[]) {
  return effects.filter(effect => effect.type === 'emit_approval_notification')
}

class LocalCommand implements fc.Command<Model, Real> {
  constructor(readonly event: SessionFsmEvent) {}
  check() {
    return true
  }
  run(m: Model, r: Real) {
    const e = this.event
    let expectNotify = false
    switch (e.type) {
      case 'SEND_STARTED':
        Object.assign(m, {
          phase: 'sending',
          task: undefined,
          card: undefined,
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
        Object.assign(m, { phase: 'awaiting_approval', task: e.taskId, card: e.approval.requestId })
        localLife(m)
        stamp(m)
        break
      }
      case 'STREAM_RESUMED':
        if (stale(m, e.taskId)) break
        Object.assign(m, { phase: 'processing', task: e.taskId, card: undefined })
        localLife(m)
        stamp(m)
        break
      case 'STREAM_TERMINAL':
        if (stale(m, e.taskId)) break
        Object.assign(m, { phase: 'idle', task: undefined, card: undefined, notified: undefined })
        localLife(m)
        stamp(m)
        break
      case 'SERVER_SNAPSHOT': {
        const snapLive = e.state !== 'idle'
        const liveInFlight = m.phase !== 'idle'
        if (!(liveInFlight && !snapLive)) {
          m.phase = e.state === 'idle' ? 'idle' : e.state
          m.task = e.activeTaskId
          m.card = e.state === 'awaiting_approval' ? e.pendingApproval?.requestId : undefined
          if (e.state === 'awaiting_approval' && e.pendingApproval && e.activeTaskId) {
            m.notified = { taskId: e.activeTaskId, requestId: e.pendingApproval.requestId }
          }
        }
        localLife(m)
        stamp(m)
        break
      }
      case 'APPROVAL_DECIDED':
        Object.assign(m, { phase: 'processing', task: e.taskId, card: undefined })
        localLife(m)
        stamp(m)
        break
      case 'CHAT_OPENED':
        // Changes nothing visible: the store keeps no entry for it.
        m.lastLocalAt = m.now
        break
      case 'RESET':
        Object.assign(m, initialEntry, { inMap: false })
        break
      case 'CHAT_DELETED':
        Object.assign(m, initialEntry, { inMap: false, lastLocalAt: null, lastSeq: 0 })
        break
      default:
        throw new Error(`model: unhandled ${e.type}`)
    }
    expireWildcard(m)
    const effects = r.fsm.dispatch(KEY, e)
    const emitted = notifications(effects)
    stats.notifications += emitted.length
    expect(emitted, `${this.toString()} notifications`).toHaveLength(expectNotify ? 1 : 0)
    assertAgrees(m, r, this.toString())
  }
  toString() {
    return `local(${JSON.stringify(this.event)})`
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
  const effectiveLast = Math.max(m.lastSeq, m.floor)
  const inGrace = m.lastLocalAt !== null && page.issuedAt - m.lastLocalAt < CATALOG_LAG_GRACE_MS
  if (page.issueSeq <= effectiveLast) {
    stats.seqRejected += 1
  } else if (inGrace) {
    stats.graceRejected += 1
  } else {
    stats.pagesApplied += 1
    m.lastSeq = page.issueSeq
    const pageTask = item.activeTaskId
    const livesSameApproval =
      item.pendingApproval &&
      m.phase === 'awaiting_approval' &&
      pageTask !== undefined &&
      pageTask === m.task
    if (livesSameApproval) {
      if (m.card !== undefined) stats.liveCardKept += 1
    } else {
      const followsSameTask = m.source !== 'catalog' && m.task !== undefined && pageTask === m.task
      if (followsSameTask && m.source !== 'catalog') stats.sameTaskKeptLocal += 1
      if (m.notified && m.notified.requestId === undefined && m.notified.taskId !== pageTask) {
        m.notified = undefined
      }
      const hadCard = m.card !== undefined
      m.phase = item.pendingApproval
        ? 'awaiting_approval'
        : item.state === 'processing' || item.state === 'awaiting_approval'
          ? item.state
          : 'idle'
      m.task = pageTask
      m.card = undefined
      if (!followsSameTask) m.source = 'catalog'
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
}

class PageCommand implements fc.Command<Model, Real> {
  constructor(readonly row: PageRow) {}
  check() {
    return true
  }
  run(m: Model, r: Real) {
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

/** A page requested earlier that resolves only now. */
class ReplayCommand implements fc.Command<Model, Real> {
  constructor(readonly back: number) {}
  check(m: Readonly<Model>) {
    return m.pages.length > 0
  }
  run(m: Model, r: Real) {
    const page = m.pages[Math.max(0, m.pages.length - 1 - this.back)]
    if (!page) throw new Error('model: replay needs an issued page')
    applyPage(m, r, page, this.toString())
  }
  toString() {
    return `replay(${this.back})`
  }
}

class AdvanceCommand implements fc.Command<Model, Real> {
  constructor(readonly ms: number) {}
  check() {
    return true
  }
  run(m: Model, r: Real) {
    m.now += this.ms
    r.clock.now = m.now
  }
  toString() {
    return `advance(${this.ms / 1000}s)`
  }
}

/** A new authority scope: entries and bookkeeping go, earlier pages are refused. */
class ScopeResetCommand implements fc.Command<Model, Real> {
  check() {
    return true
  }
  run(m: Model, r: Real) {
    Object.assign(m, initialEntry, { inMap: false, lastLocalAt: null, lastSeq: 0, floor: m.issued })
    r.fsm.reset()
    assertAgrees(m, r, this.toString())
  }
  toString() {
    return 'scopeReset'
  }
}

const task = fc.constantFrom(...TASKS)
const request = fc.constantFrom(...REQUESTS)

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
  fc.oneof(
    fc.constant({ type: 'SERVER_SNAPSHOT' as const, state: 'idle' as const }),
    task.map(activeTaskId => ({
      type: 'SERVER_SNAPSHOT' as const,
      state: 'processing' as const,
      activeTaskId,
    })),
    fc.tuple(task, request).map(([activeTaskId, requestId]) => ({
      type: 'SERVER_SNAPSHOT' as const,
      state: 'awaiting_approval' as const,
      activeTaskId,
      pendingApproval: { requestId, displayName: 'shell.exec' },
    }))
  ),
  fc.tuple(task, request).map(([taskId, requestId]) => ({
    type: 'APPROVAL_DECIDED' as const,
    taskId,
    requestId,
    decision: 'approve' as const,
  })),
  fc.constant({ type: 'CHAT_OPENED' as const }),
  fc.constant({ type: 'RESET' as const }),
  fc.constant({ type: 'CHAT_DELETED' as const })
)

const pageRow: fc.Arbitrary<PageRow> = fc.oneof(
  fc.constant<PageRow>({ state: 'idle', task: null, pending: false }),
  task.map<PageRow>(t => ({ state: 'processing', task: t, pending: false })),
  task.map<PageRow>(t => ({ state: 'awaiting_approval', task: t, pending: true })),
  // An approval the catalog reports without its task arms no dedupe.
  fc.constant<PageRow>({ state: 'awaiting_approval', task: null, pending: true })
)

const commands = fc.commands(
  [
    localEvent.map(event => new LocalCommand(event)),
    // Weighted towards pages: they are the event under test.
    pageRow.map(row => new PageCommand(row)),
    pageRow.map(row => new PageCommand(row)),
    fc.nat({ max: 3 }).map(back => new ReplayCommand(back)),
    fc
      .constantFrom(30_000, 2 * MIN, CATALOG_LAG_GRACE_MS - 1, CATALOG_LAG_GRACE_MS, 6 * MIN)
      .map(ms => new AdvanceCommand(ms)),
    fc.constant(new ScopeResetCommand()),
  ],
  { maxCommands: 40, size: 'max' }
)

describe('CATALOG_SNAPSHOT — reference model', () => {
  it('agrees with the store for interleaved local events and catalog pages', () => {
    fc.assert(
      fc.property(commands, cmds => {
        const clock = { now: T0, seq: 0 }
        const fsm = createSessionFsmStore({
          now: () => clock.now,
          currentCatalogSequence: () => clock.seq,
        })
        fc.modelRun(() => ({ model: freshModel(), real: { fsm, clock } }), cmds)
      }),
      {
        numRuns: 2_000,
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
    expect(stats.pagesApplied).toBeGreaterThan(0)
    expect(stats.sameTaskKeptLocal).toBeGreaterThan(0)
    expect(stats.liveCardKept).toBeGreaterThan(0)
    expect(stats.graceRejected).toBeGreaterThan(0)
    expect(stats.seqRejected).toBeGreaterThan(0)
    expect(stats.notifications).toBeGreaterThan(0)
  })
})
