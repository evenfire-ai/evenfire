/**
 * A6 oracle: model-based test of the whole host side of the session catalog.
 *
 * Real system: the SQLite store on a real file (every migration, the
 * dispatcher, the persist queue), the conversation manager, the publisher, the
 * rebuilder and the drain gate. Only the network is fake: the publisher and the
 * rebuilder talk to the control-api models (one catalog, one epoch, one rebuild
 * register), whose answers come from the contract's builders and which the
 * control-api differential suite checks against the real services.
 *
 * `fc.commands` drives session events, publisher cycles, rebuild polls,
 * registrations and HCC status reads, failures (5xx, 404, 401, per-event 400,
 * envelope 400, 413, unknown 4xx, an answer lost after applying), crashes,
 * backups and restores of the state.db file, drain verdicts and the clock.
 * `fc.scheduler` decides when every network answer and every worker op of the
 * publisher and the rebuilder resolves, which walks h-pub, h-snap and h-flush.
 *
 * Checked on every step: K2 (one POST in flight per publisher and per
 * rebuilder), ascending versions in every ingest body (S8), every event bound
 * to this host (S7), no start outside `active` (C6 guard, H20), every new start
 * above the seq of the poll before it (S11), and the gate (S5: the publisher
 * never holds `DRAIN_HOLD_MS` in a row nor at all with the endpoint absent; a
 * nonce never holds `REBUILD_HOLD_MS` past its first hold in a process).
 *
 * Checked at rest against a trivial reference (the C2 projection computed here
 * straight from `sessions` and `pending_approvals`):
 * - without a restore since the last completed rebuild, once the outbox is
 *   drained: V1/S1 (control-api holds exactly the live rpc sessions, a
 *   quarantined session excepted) and no more quarantines than rejections;
 * - always, after a fresh rebuild: V3 (completed, pageCount = pages sent,
 *   rowCount = rpc sessions) and V1/S1 with no exception. A restore
 *   (E17) is only guaranteed to converge through a rebuild (H44 residual).
 * - S2 as content, on every step while no restore happened and always after
 *   the final rebuild: every row control-api holds at version `v` is what the
 *   host emitted last for that session at a version ≤ `v` (a live event or a
 *   snapshot row read at watermark `v`). Applying an older state under a newer
 *   version, or labelling a snapshot row with a version below its read, breaks
 *   it. K1.
 *
 * V2 (a swept rpc session ends as a delete) is not checked: nothing reachable
 * removes an rpc session. Cancelling an approval leaves no end stamp (migration
 * 021 cleared the old ones), the end op refuses rpc sessions, and a legacy
 * ended row writes no delete. Every sweep checks the converse instead: it
 * keeps every rpc session, a cancelled one included, which V1 then requires in
 * control-api.
 *
 * Budget: `SESSION_CATALOG_ORACLE_RUNS` runs (1000 by default) of up to 40
 * commands, about 20 on average; 9–13 s on a laptop. Fewer runs do not reach
 * both restore paths (H33, H34) reliably, and the run fails when they are not
 * reached. `SESSION_CATALOG_ORACLE_SEED` replays a reported failure.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import fc from 'fast-check'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  type ParsedCatalogEvent,
  buildInvalidBatchError,
  parseHostEpoch,
  parseRebuildPhase,
  validateCatalogEvent,
} from '@clerum/session-catalog-contract'
import { type Conversation, ConversationState } from '../../core/types'
import type {
  CatalogOutboxBatch,
  CatalogOutboxRow,
  CatalogRebuildBegin,
  CatalogSnapshotPage,
  WorkerOp,
} from '../../db/worker/protocol'
import type { HostLifecycleState } from '../../lifecycle/statelessHeartbeat'
import { catalogSyncHold } from '../drainGate'
import { sessionCatalogRegressionTotal } from '../metrics'
import { catalogEventFromOutboxRow } from '../outboxEvent'
import { type SessionCatalogFetch, SessionCatalogPublisher } from '../publisher'
import { type SessionCatalogRebuildFetch, SessionCatalogRebuilder } from '../rebuilder'
import {
  type CatalogHarness,
  HOST,
  USER_A,
  USER_B,
  approvalFor,
  catalogHarness,
  connectApprovalFor,
  liveHotPendingConnects,
  openChannelSession,
  openRpcSession,
} from './catalogTestHelpers'
import { ControlApiModel, type ModelResponse, bodyVersions } from './controlApiModel'
import { ControlApiRebuildModel } from './controlApiRebuildModel'

const DRAIN_HOLD_MS = 120_000
const REBUILD_HOLD_MS = 900_000
const RUNS = Number(process.env.SESSION_CATALOG_ORACLE_RUNS ?? 1000)
const MAX_COMMANDS = 40

type PubFail = '503' | '404' | '401' | '418' | '400idx' | '400envelope' | '413' | 'lost'
type RebuildFail = '503' | 'network' | '413'

type Action =
  | { t: 'open'; user: 0 | 1; chat: number; rpc: boolean }
  | {
      t:
        | 'start'
        | 'complete'
        | 'fail'
        | 'tool'
        | 'suspend'
        | 'suspendConnect'
        | 'approve'
        | 'deny'
        | 'cancel'
        | 'approvalMode'
        | 'cancelAndSweep'
      i: number
    }
  | { t: 'rename'; i: number; title: string }
  | { t: 'sweep' }
  | { t: 'cycle' }
  | { t: 'pubFail'; mode: PubFail }
  | { t: 'rebuildFail'; mode: RebuildFail }
  | { t: 'step'; n: number }
  | { t: 'tick'; ms: number }
  | { t: 'backup' }
  | { t: 'crash' }
  | { t: 'restore' }
  | { t: 'register' }
  | { t: 'poll' }
  | { t: 'hcc' }
  | { t: 'drainVerdict' }
  | { t: 'drained' }

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    arbitrary: fc.record({
      t: fc.constant('open' as const),
      user: fc.constantFrom(0 as const, 1 as const),
      chat: fc.integer({ min: 0, max: 3 }),
      rpc: fc.constantFrom(true, true, true, false),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      t: fc.constantFrom(
        'start' as const,
        'complete' as const,
        'fail' as const,
        'tool' as const,
        'suspend' as const,
        'suspendConnect' as const,
        'approve' as const,
        'deny' as const,
        'cancel' as const,
        'approvalMode' as const,
        'cancelAndSweep' as const
      ),
      i: fc.nat({ max: 7 }),
    }),
    weight: 5,
  },
  {
    arbitrary: fc.record({
      t: fc.constant('rename' as const),
      i: fc.nat({ max: 7 }),
      title: fc.constantFrom('', 'T', 'Plan'),
    }),
    weight: 1,
  },
  { arbitrary: fc.constant({ t: 'sweep' } as const), weight: 1 },
  { arbitrary: fc.constant({ t: 'cycle' } as const), weight: 4 },
  {
    arbitrary: fc.record({
      t: fc.constant('pubFail' as const),
      mode: fc.constantFrom<PubFail>(
        '503',
        '404',
        '401',
        '418',
        '400idx',
        '400envelope',
        '413',
        'lost'
      ),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      t: fc.constant('rebuildFail' as const),
      mode: fc.constantFrom<RebuildFail>('503', 'network', '413'),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({ t: fc.constant('step' as const), n: fc.integer({ min: 1, max: 6 }) }),
    weight: 5,
  },
  {
    arbitrary: fc.record({
      t: fc.constant('tick' as const),
      ms: fc.constantFrom(1_000, 30_000, 130_000, 400_000),
    }),
    weight: 1,
  },
  { arbitrary: fc.constant({ t: 'backup' } as const), weight: 1 },
  { arbitrary: fc.constant({ t: 'crash' } as const), weight: 1 },
  { arbitrary: fc.constant({ t: 'restore' } as const), weight: 1 },
  { arbitrary: fc.constant({ t: 'register' } as const), weight: 3 },
  { arbitrary: fc.constant({ t: 'poll' } as const), weight: 5 },
  { arbitrary: fc.constant({ t: 'hcc' } as const), weight: 1 },
  { arbitrary: fc.constant({ t: 'drainVerdict' } as const), weight: 1 },
  { arbitrary: fc.constant({ t: 'drained' } as const), weight: 1 }
)

/** The reference: what the commands did that the real system cannot tell us. */
interface Reference {
  /** A state.db restored since the last completed rebuild: V1 waits for one (H44). */
  restoredSinceRebuild: boolean
  /** Per-event rejections injected; each can quarantine one row at most. */
  rejections: number
  hasBackup: boolean
  nonces: number
}

interface SessionsRow {
  id: string
  session_key: string
  channel_id: string | null
  user_id: string | null
  thread_id: string | null
  title: string | null
  started_at: number
  last_activity_at: number | null
  turn_count: number
  message_count: number
  state: string
  active_task_id: string | null
}

class CatalogSystem {
  readonly dir = mkdtempSync(path.join(tmpdir(), 'catalog-oracle-'))
  readonly dbPath = path.join(this.dir, 'state.db')
  readonly backupPath = path.join(this.dir, 'backup.db')
  readonly clock = { now: 10_000_000 }
  readonly model: ControlApiRebuildModel
  h!: CatalogHarness
  publisher!: SessionCatalogPublisher
  rebuilder!: SessionCatalogRebuilder
  generation = 0
  lifecycle: HostLifecycleState = 'active'
  /** Answers and worker ops wait for the scheduler; off while settling at rest. */
  holding = true
  readonly pending = new Set<Promise<unknown>>()
  readonly sessions = new Map<string, { user: string; chat: string; rpc: boolean }>()
  readonly everRpcIds = new Set<string>()
  readonly pubResponders: Array<(body: string) => ModelResponse | 'network'> = []
  readonly rebuildResponders: Array<() => ModelResponse | 'network'> = []
  /**
   * S9/S10: the last ingest answer revealed a regression (a 409 stale_epoch,
   * or a 200 reporting more than this state.db ever assigned), so the
   * publisher must not ack until it posts again.
   */
  private ackForbidden: string | null = null
  /**
   * Checks made inside the fake network and the wrapped worker: the code under
   * test catches what they throw (as a network or worker failure), so they are
   * recorded and asserted at rest instead.
   */
  readonly violations: string[] = []
  pubInFlight = 0
  pubMaxInFlight = 0
  rebuildPostsInFlight = 0
  rebuildMaxPostsInFlight = 0
  /** S11: the seq the last poll of this process showed, with its db id. */
  private lastPolled: { dbId: string; seq: number } | null = null
  private lastStartPair = new Map<string, string>()
  private lastLifecycleSeen: HostLifecycleState | null = null
  private pubHoldSince: number | null = null
  private readonly rebuildHoldFirst = new Map<string, number>()
  /**
   * S2: per session key, every state the host emitted, by version, decoded
   * with the real outbox decoder and contract validator. Sampled after every
   * command, before any ack can remove a row; a command that writes twice
   * leaves only its last state, and no publisher read can fall between.
   */
  private readonly emitted = new Map<string, Map<number, ParsedCatalogEvent>>()
  /** A restore happened: rows of the lost timeline may stay until a rebuild (H44). */
  restored = false
  /** The batch the publisher is posting (one POST in flight): its epoch and watermark. */
  private batchEpoch = ''
  private batchWatermark = 0
  /**
   * Per epoch, the highest watermark of a snapshot page this process read with
   * rows (each such page is posted, and control-api reports its watermark), and
   * the epoch the running rebuild rotated to. Process memory: reset on boot.
   */
  private pageWatermarkRead = new Map<string, number>()
  private rebuildEpoch: string | null = null
  private task = 0

  constructor(private readonly s: fc.Scheduler) {
    this.model = new ControlApiRebuildModel(new ControlApiModel(HOST), {
      now: () => this.clock.now,
    })
  }

  async boot(): Promise<void> {
    this.h = catalogHarness({ dbPath: this.dbPath, cacheSize: 64 })
    // What a booting pod does before serving: the cold-start reapers.
    await this.h.handle.store.reapProcessingSessions(Date.now())
    await this.h.handle.store.reapExpiredAwaitingApprovalSessions(Date.now())
    this.generation += 1
    this.lifecycle = 'active'
    this.lastPolled = null
    this.lastStartPair = new Map()
    this.lastLifecycleSeen = null
    this.pubHoldSince = null
    this.pageWatermarkRead = new Map()
    this.rebuildEpoch = null
    const runOp = this.runOpFor(this.h)
    this.publisher = new SessionCatalogPublisher({
      hostRef: HOST,
      gatewayBaseUrl: 'https://gateway.example',
      runOp,
      getAccessToken: () => 'runtime-access',
      refreshOnUnauthorized: async () => undefined,
      redactTitle: title => title,
      drainHoldMs: DRAIN_HOLD_MS,
      requestTimeoutMs: 600_000,
      fetchImpl: this.publishFetch,
      now: () => this.clock.now,
      // As main.ts wires it: read on each answer, the rebuilder is built below.
      getSnapshotPageWatermarks: () => this.rebuilder,
    })
    const generation = this.generation
    this.rebuilder = new SessionCatalogRebuilder({
      hostRef: HOST,
      gatewayBaseUrl: 'https://gateway.example',
      runOp,
      getAccessToken: () => 'runtime-access',
      refreshOnUnauthorized: async () => undefined,
      redactTitle: title => title,
      getLifecycleState: () => {
        if (generation === this.generation) this.lastLifecycleSeen = this.lifecycle
        return this.lifecycle
      },
      holdMs: REBUILD_HOLD_MS,
      requestTimeoutMs: 600_000,
      fetchImpl: this.rebuildFetch,
      now: () => this.clock.now,
      sleep: async (ms, signal) => {
        this.clock.now += ms
        await this.hold(signal)
      },
    })
  }

  // ─── fake network and scheduled worker ────────────────────────────────

  private runOpFor(h: CatalogHarness): <T>(op: WorkerOp) => Promise<T> {
    return async <T>(op: WorkerOp) => {
      await this.hold()
      if (op.kind === 'catalog_outbox_ack' && h === this.h && this.ackForbidden !== null) {
        this.violate(`S9/S10: ack after a ${this.ackForbidden} answer`)
      }
      const result = await h.handle.persistQueue.enqueueSync<T>(op)
      if (h === this.h) {
        if (op.kind === 'catalog_outbox_batch') {
          this.batchEpoch = (result as CatalogOutboxBatch).hostEpoch
          this.batchWatermark = (result as CatalogOutboxBatch).watermark
        } else if (op.kind === 'catalog_rebuild_begin') {
          this.rebuildEpoch = (result as CatalogRebuildBegin).hostEpoch
        } else if (op.kind === 'catalog_snapshot_page' && this.rebuildEpoch !== null) {
          const page = result as CatalogSnapshotPage
          if (page.rawCount > 0) {
            this.pageWatermarkRead.set(
              this.rebuildEpoch,
              Math.max(this.pageWatermarkRead.get(this.rebuildEpoch) ?? 0, page.watermark)
            )
          }
        }
      }
      return result
    }
  }

  /** Waits for the scheduler while holding; an aborted request stops waiting. */
  private async hold(signal?: AbortSignal): Promise<void> {
    if (!this.holding) return
    const released = this.s.schedule(Promise.resolve(), 'release')
    if (!signal) {
      await released
      return
    }
    await Promise.race([
      released,
      new Promise<void>(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      }),
    ])
  }

  private readonly publishFetch: SessionCatalogFetch = async (_url, init) => {
    this.pubInFlight += 1
    this.pubMaxInFlight = Math.max(this.pubMaxInFlight, this.pubInFlight)
    try {
      const body = init.body
      const versions = bodyVersions(body)
      if (versions.some((v, i) => i > 0 && v <= versions[i - 1]!)) {
        this.violate(`S8: versions not ascending in a POST: ${versions.join(',')}`)
      }
      for (const event of (JSON.parse(body) as { events: Array<{ fields: { hostRef?: string } }> })
        .events) {
        if (event.fields.hostRef !== HOST) this.violate('S7: an event bound to another host')
      }
      // What control-api may know of the batch's epoch without this database
      // having lost commits: the batch's watermark (its bisection halves share
      // it), or a snapshot page of that epoch this process read, even after
      // the batch.
      const bound = Math.max(this.batchWatermark, this.pageWatermarkRead.get(this.batchEpoch) ?? 0)
      const override = this.pubResponders.shift()
      const answer = override ? override(body) : this.model.ingest.handle(body)
      this.ackForbidden = null
      if (answer !== 'network') {
        if (answer.status === 403) this.violate('S7: control-api saw a foreign binding')
        const reported = (answer.body as { lastAppliedVersion?: number } | undefined)
          ?.lastAppliedVersion
        if (answer.status === 409) this.ackForbidden = 'stale_epoch'
        else if (answer.status === 200 && reported !== undefined && reported > bound) {
          this.ackForbidden = 'regression'
        }
      }
      await this.hold()
      if (answer === 'network') throw new TypeError('fetch failed')
      return { status: answer.status, json: async () => answer.body }
    } finally {
      this.pubInFlight -= 1
    }
  }

  private readonly rebuildFetch: SessionCatalogRebuildFetch = async (_url, init) => {
    const generation = this.generation
    if (init.method === 'GET') {
      const answer = this.model.poll()
      if (answer.status === 200) {
        const epoch = (answer.body as { currentEpoch: string | null }).currentEpoch
        const parsed = epoch === null ? null : parseHostEpoch(epoch)
        if (generation === this.generation) {
          this.lastPolled =
            parsed && parsed.ok ? { dbId: parsed.dbId, seq: parsed.epochSeqNumber } : null
        }
      }
      await this.hold(init.signal)
      if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      return { status: answer.status, json: async () => answer.body }
    }
    this.rebuildPostsInFlight += 1
    this.rebuildMaxPostsInFlight = Math.max(this.rebuildMaxPostsInFlight, this.rebuildPostsInFlight)
    try {
      const raw = init.body ?? ''
      const parsed = parseRebuildPhase(JSON.parse(raw))
      if (parsed.ok && parsed.phase.phase === 'start' && generation === this.generation) {
        const phase = parsed.phase
        if (this.lastLifecycleSeen !== 'active') {
          this.violate(`C6/H20: a start with the heartbeat ${this.lastLifecycleSeen}`)
        }
        const pair = `${phase.hostEpoch}/${phase.snapshotVersion}`
        const retry = this.lastStartPair.get(phase.nonce) === pair
        if (!retry && this.lastPolled && this.lastPolled.dbId === phase.dbId) {
          if (phase.epochSeqNumber <= this.lastPolled.seq) {
            this.violate(
              `S11: start at seq ${phase.epochSeqNumber}, poll showed ${this.lastPolled.seq}`
            )
          }
        }
        this.lastStartPair.set(phase.nonce, pair)
      }
      const override = this.rebuildResponders.shift()
      const answer = override ? override() : this.model.phase(raw)
      await this.hold(init.signal)
      if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError')
      if (answer === 'network') throw new TypeError('fetch failed')
      return { status: answer.status, json: async () => answer.body }
    } finally {
      this.rebuildPostsInFlight -= 1
    }
  }

  private violate(message: string): void {
    this.violations.push(message)
  }

  // ─── commands ──────────────────────────────────────────────────────────

  private track(work: Promise<unknown>): void {
    const tracked = work.finally(() => this.pending.delete(tracked))
    this.pending.add(tracked)
  }

  /** Releases every scheduled answer and op until nothing is in flight. */
  async settle(): Promise<void> {
    for (let i = 0; i < 20_000; i += 1) {
      if (this.pending.size === 0 && this.s.count() === 0) return
      if (this.s.count() > 0) await this.s.waitOne()
      else await new Promise(resolve => setImmediate(resolve))
    }
    throw new Error('the system did not settle')
  }

  private rpcKeys(): string[] {
    return (
      this.h.db
        .prepare("SELECT session_key FROM sessions WHERE channel_type = 'rpc' ORDER BY id")
        .all() as Array<{ session_key: string }>
    ).map(r => r.session_key)
  }

  private async target(i: number): Promise<{ conv: Conversation; key: string } | undefined> {
    const keys = this.rpcKeys()
    if (keys.length === 0) return undefined
    const key = keys[i % keys.length]!
    const meta = this.sessions.get(key)!
    return openRpcSession(this.h, meta.user, meta.chat)
  }

  async exec(action: Action, ref: Reference): Promise<void> {
    const { h } = this
    switch (action.t) {
      case 'open': {
        const user = action.user === 0 ? USER_A : USER_B
        const chat = `${action.rpc ? 'chat' : 'chan'}-${action.chat}`
        const opened = action.rpc
          ? await openRpcSession(h, user, chat)
          : await openChannelSession(h, user, 'slack', 'C-oracle', chat)
        this.sessions.set(opened.key, { user, chat, rpc: action.rpc })
        if (action.rpc) this.everRpcIds.add(opened.conv.id)
        break
      }
      case 'start':
      case 'complete':
      case 'fail':
      case 'tool':
      case 'suspend':
      case 'suspendConnect':
      case 'approve':
      case 'deny':
      case 'cancel':
      case 'approvalMode':
      case 'cancelAndSweep':
      case 'rename': {
        const target = await this.target(action.i)
        if (!target) break
        await this.sessionEvent(action, target)
        break
      }
      case 'sweep':
        await this.sweep()
        break
      case 'cycle':
        this.track(this.publisher.flushNow({ timeoutMs: 600_000 }))
        break
      case 'pubFail':
        if (action.mode === '400idx' || action.mode === '413') ref.rejections += 1
        this.pubResponders.push(body => {
          switch (action.mode) {
            case 'lost':
              this.model.ingest.handle(body)
              return 'network'
            case '400idx':
              return {
                status: 400,
                body: buildInvalidBatchError({ eventIndex: 0, reason: 'skew' }),
              }
            case '400envelope':
              return { status: 400, body: buildInvalidBatchError({ reason: 'invalid_epoch' }) }
            case '413':
              return { status: 413, body: buildInvalidBatchError({ reason: 'body_too_large' }) }
            default:
              return { status: Number(action.mode), body: {} }
          }
        })
        break
      case 'rebuildFail':
        this.rebuildResponders.push(() => {
          switch (action.mode) {
            case 'network':
              return 'network'
            case '413':
              return { status: 413, body: buildInvalidBatchError({ reason: 'body_too_large' }) }
            default:
              return { status: 503, body: {} }
          }
        })
        break
      case 'step':
        for (let i = 0; i < action.n && this.s.count() > 0; i += 1) await this.s.waitOne()
        break
      case 'tick':
        this.clock.now += action.ms
        break
      case 'backup':
        // A real copy of the file, as a backup tool takes it: checkpoint the
        // WAL into the main file first.
        h.db.pragma('wal_checkpoint(TRUNCATE)')
        copyFileSync(this.dbPath, this.backupPath)
        ref.hasBackup = true
        break
      case 'crash':
        await this.restart(false)
        break
      case 'restore':
        if (!ref.hasBackup) break
        await this.restart(true)
        ref.restoredSinceRebuild = true
        break
      case 'register':
        ref.nonces += 1
        this.model.register(`oracle-${String(ref.nonces).padStart(4, '0')}`)
        break
      case 'poll':
        this.track(this.rebuilder.pollNow())
        break
      case 'hcc':
        this.model.status()
        break
      case 'drainVerdict':
        // The heartbeat's drain: final checkpoint, then the catalog flush.
        if (this.lifecycle === 'active') {
          this.lifecycle = 'draining'
          this.track(this.publisher.flushNow({ timeoutMs: 600_000 }))
        }
        break
      case 'drained':
        // A drained host still polls (H20): the start guard must hold.
        if (this.lifecycle === 'draining') {
          this.lifecycle = 'drained'
          this.track(this.rebuilder.pollNow())
        }
        break
    }
    await h.handle.persistQueue.drain()
    this.observe()
  }

  private async sessionEvent(
    action: Extract<Action, { i: number }>,
    { conv, key }: { conv: Conversation; key: string }
  ): Promise<void> {
    const { manager } = this.h
    switch (action.t) {
      case 'start':
        if (conv.state === ConversationState.Idle)
          await manager.startTurn(conv, 'go', `task-${(this.task += 1)}`, null, 'Auto')
        break
      case 'complete':
        if (conv.state === ConversationState.Processing) await manager.completeTurn(conv, 'ok')
        break
      case 'fail':
        if (conv.state === ConversationState.Processing) await manager.failTurn(conv)
        break
      case 'tool':
        if (conv.state === ConversationState.Processing)
          manager.recordToolCall(conv, { name: 'shell_exec', parameters: {}, result: 'r' })
        break
      case 'suspend':
        if (conv.state === ConversationState.Processing)
          await manager.suspendForApproval(conv, approvalFor(`req-${(this.task += 1)}`))
        break
      case 'suspendConnect':
        if (conv.state === ConversationState.Processing)
          await manager.suspendForApproval(
            conv,
            connectApprovalFor(action.i % 2 === 0 ? 'github' : 'jira')
          )
        break
      case 'approve':
        if (conv.state === ConversationState.AwaitingApproval)
          await manager.approve(conv, false, conv.user_id)
        break
      case 'deny':
        if (conv.state === ConversationState.AwaitingApproval)
          await manager.deny(conv, { userId: conv.user_id })
        break
      case 'cancel':
        if (conv.state === ConversationState.AwaitingApproval)
          await manager.clearPendingApproval(key)
        break
      case 'approvalMode':
        await manager.setApprovalMode(
          conv,
          conv.approval_mode === 'auto' ? 'manual' : 'auto',
          { ceiling: 'allow_all', cap: 'allow_all', channelSwitch: 'allow_all' },
          'route'
        )
        break
      case 'cancelAndSweep':
        // A cancel returns the session to idle, live: the sweep must keep it.
        if (conv.state === ConversationState.Idle) {
          await manager.startTurn(conv, 'go', `task-${(this.task += 1)}`)
          await manager.suspendForApproval(conv, approvalFor(`req-${(this.task += 1)}`))
          await manager.clearPendingApproval(key)
          await this.sweep()
        }
        break
      case 'rename':
        manager.setTitle(conv, (action as { title: string }).title)
        break
    }
  }

  private rpcIds(): string[] {
    return (
      this.h.db
        .prepare("SELECT id FROM sessions WHERE channel_type = 'rpc' ORDER BY id")
        .all() as Array<{ id: string }>
    ).map(r => r.id)
  }

  private async sweep(): Promise<void> {
    const before = this.rpcIds()
    await this.h.handle.persistQueue.enqueueSync({
      kind: 'sweep_expired',
      nowEpoch: Date.now() / 1000 + 30 * 24 * 3600,
      ttlSeconds: 1,
    })
    expect(this.rpcIds(), 'a sweep removed an rpc session').toEqual(before)
  }

  /** Kills the process at rest (memory gone, file kept), optionally restoring the backup. */
  private async restart(restore: boolean): Promise<void> {
    await this.settle()
    await this.publisher.stop({ timeoutMs: 0 })
    await this.rebuilder.stop({ timeoutMs: 0 })
    await this.h.shutdown()
    let restoredWatermark: number | null = null
    if (restore) {
      copyFileSync(this.backupPath, this.dbPath)
      for (const suffix of ['-wal', '-shm']) rmSync(`${this.dbPath}${suffix}`, { force: true })
      // Read before boot: its cold-start reapers already emit on the restored
      // timeline, and a version they take must not count as the backup's.
      const file = new Database(this.dbPath, { readonly: true })
      try {
        restoredWatermark =
          (
            file.prepare('SELECT next_version FROM catalog_meta WHERE id = 1').get() as {
              next_version: number
            }
          ).next_version - 1
      } finally {
        file.close()
      }
    }
    await this.boot()
    if (restoredWatermark !== null) {
      // Versions above the backup's watermark belong to the lost timeline:
      // the restored state.db assigns them again to other states.
      this.restored = true
      for (const history of this.emitted.values()) {
        for (const version of [...history.keys()]) {
          if (version > restoredWatermark) history.delete(version)
        }
      }
    }
  }

  // ─── per-step checks ───────────────────────────────────────────────────

  /** Violations, S5 on the gate, the emitted history, and S2 while no restore happened. */
  observe(): void {
    expect(this.violations).toEqual([])
    const now = this.clock.now
    const publishing = this.publisher.wantsHold(now)
    const rebuilding = this.rebuilder.wantsHold(now)
    expect(catalogSyncHold(this.publisher, this.rebuilder, now)).toBe(publishing || rebuilding)
    if (this.publisher.getState().endpointAbsent) {
      expect(publishing, 'S5: no hold while the endpoint is absent').toBe(false)
    }
    if (publishing) {
      this.pubHoldSince ??= now
      expect(now - this.pubHoldSince, 'S5: publisher hold bound').toBeLessThan(DRAIN_HOLD_MS)
    } else {
      this.pubHoldSince = null
    }
    if (rebuilding) {
      // The nonce running here: private, read only to key the bound.
      const nonce = (this.rebuilder as unknown as { active: { nonce: string } | null }).active!
        .nonce
      const id = `${this.generation}/${nonce}`
      const first = this.rebuildHoldFirst.get(id) ?? now
      this.rebuildHoldFirst.set(id, first)
      expect(now - first, 'S5: a nonce holds at most once per process').toBeLessThan(
        REBUILD_HOLD_MS
      )
    }
    this.recordEmitted()
    if (!this.restored) this.expectRowsAreEmittedStates()
  }

  private recordEmitted(): void {
    const rows = this.h.db
      .prepare('SELECT session_id, version, kind, payload FROM session_catalog_outbox')
      .all() as Array<{
      session_id: string
      version: number
      kind: 'upsert' | 'delete'
      payload: string
    }>
    for (const raw of rows) {
      const row: CatalogOutboxRow = {
        sessionId: raw.session_id,
        version: raw.version,
        kind: raw.kind,
        payload: raw.payload,
      }
      const validated = validateCatalogEvent(catalogEventFromOutboxRow(row))
      if (!validated.ok) continue
      const key = `${validated.event.userId}:${validated.event.chatId}`
      const history = this.emitted.get(key) ?? new Map<number, ParsedCatalogEvent>()
      history.set(row.version, validated.event)
      this.emitted.set(key, history)
    }
  }

  /** S2 as content: each row is the host's last emitted state at or below its version. */
  expectRowsAreEmittedStates(): void {
    for (const [key, row] of this.model.ingest.rows) {
      const history = this.emitted.get(key)
      const versions = [...(history?.keys() ?? [])].filter(v => v <= row.version)
      const last = versions.length > 0 ? history!.get(Math.max(...versions)) : undefined
      expect(last, `S2: ${key} at v${row.version} is not a state the host emitted`).toBeDefined()
      expect(row.deleted, `S2: ${key} at v${row.version}`).toBe(last!.kind === 'delete')
      if (row.deleted) continue
      expect(contentOf(row.event), `S2: ${key} at v${row.version}`).toEqual(contentOf(last!))
    }
  }

  // ─── at rest ───────────────────────────────────────────────────────────

  async drainOutbox(): Promise<void> {
    for (let i = 0; i < 50; i += 1) {
      const batch = await this.h.handle.persistQueue.enqueueSync<CatalogOutboxBatch>({
        kind: 'catalog_outbox_batch',
        limit: 100,
      })
      if (batch.rows.length === 0) return
      await this.publisher.flushNow({ timeoutMs: 600_000 })
      this.observe()
    }
    throw new Error('the outbox did not drain with control-api healthy')
  }

  quarantined(): Set<string> {
    return new Set(
      (
        this.h.db
          .prepare('SELECT session_id FROM session_catalog_outbox WHERE quarantined_at IS NOT NULL')
          .all() as Array<{ session_id: string }>
      ).map(r => r.session_id)
    )
  }

  /**
   * V1/S1/S12: the live rows of control-api are exactly the rpc sessions'
   * projection. Returns how many of them carry a pendingConnect.
   */
  async expectCatalogMatchesSessions(except: Set<string>): Promise<number> {
    const rows = this.h.db
      .prepare("SELECT * FROM sessions WHERE channel_type = 'rpc'")
      .all() as SessionsRow[]
    const pending = new Set(
      (
        this.h.db.prepare('SELECT DISTINCT session_id FROM pending_approvals').all() as Array<{
          session_id: string
        }>
      ).map(r => r.session_id)
    )
    // S12 reference: what the live host presents to the desktop (the hot list
    // view, see liveHotPendingConnects). Server names here are short, so the
    // contract bound never applies.
    const presented = await liveHotPendingConnects(this.h, [USER_A, USER_B])
    const excepted = new Set(
      rows.filter(r => except.has(r.id)).map(r => `${r.user_id}:${r.thread_id}`)
    )
    const expected: Record<string, unknown> = {}
    for (const row of rows) {
      const key = `${row.user_id}:${row.thread_id}`
      if (excepted.has(key)) continue
      expected[key] = {
        hostRef: row.channel_id,
        userId: row.user_id,
        chatId: row.thread_id,
        title: row.title ? row.title : null,
        startedAtMs: Math.round(row.started_at * 1000),
        lastActivityAtMs: Math.round((row.last_activity_at ?? row.started_at) * 1000),
        turnCount: row.turn_count,
        messageCount: row.message_count,
        state: row.state,
        activeTaskId: row.active_task_id ? row.active_task_id : null,
        pendingApproval: row.state === 'awaiting_approval' && pending.has(row.id),
        pendingConnect: presented.get(row.session_key) ?? null,
      }
    }
    const held: Record<string, unknown> = {}
    for (const [key, row] of this.model.ingest.rows) {
      if (row.deleted || excepted.has(key)) continue
      const e = row.event
      held[key] = {
        hostRef: e.hostRef,
        userId: e.userId,
        chatId: e.chatId,
        title: e.title,
        startedAtMs: e.startedAtMs,
        lastActivityAtMs: e.lastActivityAtMs,
        turnCount: e.turnCount,
        messageCount: e.messageCount,
        state: e.state,
        activeTaskId: e.activeTaskId,
        pendingApproval: e.pendingApproval,
        pendingConnect: e.pendingConnect,
      }
      if (e.pendingConnect !== null) expect(e.pendingApproval, 'S12').toBe(true)
    }
    for (const key of Object.keys(held)) {
      expect(key.split(':')[1]?.startsWith('chan-'), 'S1: no channel session').toBe(false)
    }
    expect(held).toEqual(expected)
    return Object.values(held).filter(row => (row as { pendingConnect: unknown }).pendingConnect)
      .length
  }

  async shutdown(): Promise<void> {
    await this.publisher.stop({ timeoutMs: 0 })
    await this.rebuilder.stop({ timeoutMs: 0 })
    await this.h.shutdown()
    rmSync(this.dir, { recursive: true, force: true })
  }
}

const CONNECT_AT_REST: readonly Action[] = [
  { t: 'open', user: 0, chat: 0, rpc: true },
  { t: 'start', i: 0 },
  { t: 'suspendConnect', i: 0 },
]

class Step implements fc.AsyncCommand<Reference, CatalogSystem> {
  constructor(readonly action: Action) {}
  check(): boolean {
    return true
  }
  async run(ref: Reference, sys: CatalogSystem): Promise<void> {
    await sys.exec(this.action, ref)
  }
  toString(): string {
    return JSON.stringify(this.action)
  }
}

async function regressions(): Promise<Record<string, number>> {
  return Object.fromEntries(
    (await sessionCatalogRegressionTotal.get()).values.map(v => [String(v.labels.signal), v.value])
  )
}

describe('session catalog A6 oracle', () => {
  const before: Record<string, number> = {}
  const restUsed = { quarantineChecked: 0, liveV1Checked: 0, rebuilds: 0, connectChecked: 0 }

  const logLevel = process.env.LOG_LEVEL

  beforeAll(async () => {
    Object.assign(before, await regressions())
    // Thousands of runs log every backoff and rebuild: keep the output readable.
    process.env.LOG_LEVEL = 'silent'
  })

  afterAll(() => {
    if (logLevel === undefined) delete process.env.LOG_LEVEL
    else process.env.LOG_LEVEL = logLevel
  })

  it('A4 holds at rest for any interleaving of events, answers, failures, restores and rebuilds', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.commands([actionArb.map(a => new Step(a))], {
          maxCommands: MAX_COMMANDS,
          size: 'max',
        }),
        async (s, commands) => {
          const sys = new CatalogSystem(s)
          await sys.boot()
          const ref: Reference = {
            restoredSinceRebuild: false,
            rejections: 0,
            hasBackup: false,
            nonces: 0,
          }
          try {
            await fc.asyncModelRun(() => ({ model: ref, real: sys }), commands)
            await sys.settle()
            sys.observe()

            // Rest: control-api healthy, nothing held, the pod alive and active.
            sys.holding = false
            sys.pubResponders.length = 0
            sys.rebuildResponders.length = 0
            if (sys.lifecycle !== 'active') await sys.exec({ t: 'crash' }, ref)
            await sys.drainOutbox()

            if (!ref.restoredSinceRebuild) {
              const quarantined = sys.quarantined()
              expect(quarantined.size).toBeLessThanOrEqual(ref.rejections)
              await sys.expectCatalogMatchesSessions(quarantined)
              restUsed.liveV1Checked += 1
              if (quarantined.size > 0) restUsed.quarantineChecked += 1
            }

            // A fresh rebuild: V3, then V1 with no exception.
            ref.nonces += 1
            const nonce = `oracle-${String(ref.nonces).padStart(4, '0')}`
            sys.model.register(nonce)
            await sys.rebuilder.pollNow()
            expect(sys.rebuilder.getLastOutcome()).toEqual({ nonce, outcome: 'completed' })
            const rebuild = sys.model.get(nonce)!
            expect(rebuild.status).toBe('completed')
            const phases = sys.model.phases
              .map(p => JSON.parse(p.raw) as Record<string, unknown>)
              .filter(p => p.nonce === nonce && p.attempt === rebuild.attempt)
            const pageSeqs = new Set(phases.filter(p => p.phase === 'rows').map(p => p.pageSeq))
            const end = phases.find(p => p.phase === 'end')!
            expect(end.pageCount, 'V3: pageCount = pages sent').toBe(pageSeqs.size)
            const rpcCount = (
              sys.h.db
                .prepare("SELECT COUNT(*) AS n FROM sessions WHERE channel_type = 'rpc'")
                .get() as { n: number }
            ).n
            expect(rebuild.rowCount, 'V3: every rpc session is in the snapshot').toBe(rpcCount)
            expect(sys.model.ingest.needsRebuild).toBe(false)
            restUsed.rebuilds += 1

            await sys.drainOutbox()
            if ((await sys.expectCatalogMatchesSessions(new Set())) > 0)
              restUsed.connectChecked += 1

            // K1, K2, S2.
            expect(
              (
                sys.h.db.prepare('SELECT COUNT(*) AS n FROM session_catalog_outbox').get() as {
                  n: number
                }
              ).n
            ).toBeLessThanOrEqual(sys.everRpcIds.size)
            expect(sys.pubMaxInFlight, 'K2: publisher').toBeLessThanOrEqual(1)
            expect(sys.rebuildMaxPostsInFlight, 'K2: rebuilder').toBeLessThanOrEqual(1)
            // After the final rebuild every row is of the current timeline.
            sys.expectRowsAreEmittedStates()
            // The final start and drain run without observe() on an empty outbox.
            expect(sys.violations).toEqual([])
          } finally {
            sys.holding = false
            // A failed assertion already failed the run; settling only frees the store.
            await sys.settle().catch(() => undefined)
            await sys.shutdown()
          }
        }
      ),
      {
        numRuns: RUNS,
        // A pendingConnect left at rest needs a connect suspension that no
        // later step resolves, which random runs reach only now and then; the
        // example reaches it in every run so the S12 coverage check below is
        // deterministic while the random runs keep exploring.
        examples: [
          [
            fc.sample(fc.scheduler(), { seed: 1, numRuns: 1 })[0]!,
            CONNECT_AT_REST.map(action => new Step(action)),
          ],
        ],
        // Replays a reported failure: SESSION_CATALOG_ORACLE_SEED=<seed>.
        ...(process.env.SESSION_CATALOG_ORACLE_SEED
          ? { seed: Number(process.env.SESSION_CATALOG_ORACLE_SEED) }
          : {}),
      }
    )

    // The runs must have reached the paths A4 is about, not only the happy one.
    const after = await regressions()
    expect(
      (after.applied ?? 0) - (before.applied ?? 0),
      'H34: a restore with the same seq was detected by a 200'
    ).toBeGreaterThan(0)
    expect(
      (after.stale_epoch ?? 0) - (before.stale_epoch ?? 0),
      'H33: a restore below the seq was detected by a 409'
    ).toBeGreaterThan(0)
    expect(restUsed.liveV1Checked).toBeGreaterThan(0)
    expect(restUsed.quarantineChecked).toBeGreaterThan(0)
    expect(restUsed.connectChecked, 'S12 reached with a pendingConnect at rest').toBeGreaterThan(0)
  }, 600_000)
})

function contentOf(event: ParsedCatalogEvent): Record<string, unknown> {
  return {
    hostRef: event.hostRef,
    userId: event.userId,
    chatId: event.chatId,
    title: event.title,
    startedAtMs: event.startedAtMs,
    lastActivityAtMs: event.lastActivityAtMs,
    turnCount: event.turnCount,
    messageCount: event.messageCount,
    state: event.state,
    activeTaskId: event.activeTaskId,
    pendingApproval: event.pendingApproval,
    pendingConnect: event.pendingConnect,
  }
}
