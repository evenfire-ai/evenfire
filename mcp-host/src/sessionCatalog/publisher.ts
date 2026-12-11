/**
 * Session catalog publisher: drains the outbox the worker fills in the same
 * transaction as every session change, and posts it to control-api's ingest
 * through the workflow-approval gateway.
 *
 * Delivery rules the ingest depends on:
 * - Ascending versions only, one POST in flight. A rejected batch is split in a
 *   lower and an upper half by version and the lower half is resolved in full
 *   before the upper one is sent, so control-api never processes a version
 *   below one it already processed in the same epoch.
 * - Nothing is acked that control-api did not report as processed, and the ack
 *   is conditional on the version sent (a row rewritten mid-flight survives).
 * - A stale epoch or a 200 that reports more than this state.db ever assigned
 *   means this database fell behind what control-api saw: the epoch jumps above
 *   it and the outbox is resent, never acked.
 * - A status nobody listed backs off without acking: no silent loss on a new
 *   code.
 *
 * What leaves the host is redacted and validated with the shared contract
 * first; a row that cannot be sent goes to quarantine without leaving the host.
 * Logs never carry a title, a payload or a session key.
 *
 * Publishing is not activity: this never touches the heartbeat's idle clock.
 */
import {
  MAX_INGEST_BODY_BYTES,
  MAX_INGEST_EVENTS,
  parseBindingMismatchError,
  parseHostEpoch,
  parseIngestResponse,
  parseInvalidBatchError,
  parseStaleEpochError,
  parseUnknownNonceError,
} from '@clerum/session-catalog-contract'
import type {
  CatalogMetaSnapshot,
  CatalogOutboxBatch,
  CatalogOutboxRow,
  WorkerOp,
} from '../db/worker/protocol'
import { logger } from '../logger'
import {
  type PublishResult,
  sessionCatalogDrainHoldSeconds,
  sessionCatalogOutboxPending,
  sessionCatalogOutboxQuarantined,
  sessionCatalogPublishTotal,
  sessionCatalogRegressionTotal,
  sessionCatalogStaleEpochTotal,
} from './metrics'
import { type UnvalidatedCatalogEvent, catalogEventFromOutboxRow } from './outboxEvent'
import type { SnapshotPageWatermarks } from './rebuilder'
import { type WireShape, prepareCatalogWire } from './wire'

export const SESSION_CATALOG_EVENTS_PATH = '/api/v1/mcp-host/session-catalog/events'
export const DEFAULT_SESSION_CATALOG_DRAIN_HOLD_MS = 120_000
export const SESSION_CATALOG_PENDING_INTERVAL_MS = 1_000
export const SESSION_CATALOG_IDLE_INTERVAL_MS = 10_000
export const SESSION_CATALOG_ABSENT_RETRY_MS = 5 * 60_000
export const SESSION_CATALOG_MAX_BACKOFF_MS = 60_000
const OUTBOX_BATCH_LIMIT = 100
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const RETRYABLE_CLIENT_STATUSES = new Set([408, 425, 429])

/** Structural fetch so tests inject a fake without DOM lib types. */
export type SessionCatalogFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }
) => Promise<{ status: number; json(): Promise<unknown> }>

export interface SessionCatalogPublisherOptions {
  /** CLERUM_HOST_NAME: every event must bind to it before it leaves the host. */
  hostRef: string
  /** MCP_HOST_GATEWAY_URL. */
  gatewayBaseUrl: string
  /** Runs a worker op and resolves with its result (the persist queue's sync path). */
  runOp: <T>(op: WorkerOp) => Promise<T>
  /** Current runtime access token; throws when it is unavailable. */
  getAccessToken: () => string
  /** Refreshes the shared runtime token once after a 401. */
  refreshOnUnauthorized?: () => Promise<void>
  /** Same operator secret redaction as the session list read path. */
  redactTitle: (title: string) => string
  drainHoldMs?: number
  /** Ingest body cap; the contract's by default. */
  maxBodyBytes?: number
  requestTimeoutMs?: number
  fetchImpl?: SessionCatalogFetch
  now?: () => number
  /**
   * The rebuilder's record of the snapshot pages it read, read on every 200.
   * A getter, not the value: the rebuilder is built after the publisher.
   */
  getSnapshotPageWatermarks?: () => SnapshotPageWatermarks | null | undefined
}

export interface SessionCatalogPublisherState {
  pendingCount: number
  pendingSince: number | null
  endpointAbsent: boolean
  lastSuccessAt: number | null
}

/** How one POST (or one bisection branch) ended. */
type Delivery =
  /** Processed and acked, or the bad event quarantined: keep going. */
  | 'done'
  /** Epoch jump or rotation: stop without acking the rest, resend next cycle. */
  | 'cut'
  /** Transient or unknown failure: stop without acking, back off. */
  | 'backoff'
  /** Gateway or control-api predates the endpoint. */
  | 'absent'

type CycleOutcome = 'idle' | Delivery

interface PreparedEvent {
  row: CatalogOutboxRow
  /** What goes on the wire: the validated event, contract fields only. */
  wire: WireShape
  bytes: number
}

export class SessionCatalogPublisher {
  private readonly hostRef: string
  private readonly url: string
  private readonly runOp: <T>(op: WorkerOp) => Promise<T>
  private readonly getAccessToken: () => string
  private readonly refreshOnUnauthorized?: () => Promise<void>
  private readonly redactTitle: (title: string) => string
  private readonly drainHoldMs: number
  private readonly maxBodyBytes: number
  private readonly requestTimeoutMs: number
  private readonly fetchImpl: SessionCatalogFetch
  private readonly now: () => number
  private readonly getSnapshotPageWatermarks: () => SnapshotPageWatermarks | null | undefined

  private pendingCount = 0
  private pendingSince: number | null = null
  private endpointAbsent = false
  private lastSuccessAt: number | null = null
  private backoffMs = 0
  private warned404 = false

  private started = false
  private stopped = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlight: Promise<void> | null = null
  private lastCycleStartedAt = Number.NEGATIVE_INFINITY

  constructor(options: SessionCatalogPublisherOptions) {
    if (!options.hostRef.trim()) {
      throw new Error('[SessionCatalogPublisher] hostRef must be non-empty (CLERUM_HOST_NAME)')
    }
    if (!options.gatewayBaseUrl.trim()) {
      throw new Error('[SessionCatalogPublisher] gatewayBaseUrl must be non-empty')
    }
    this.hostRef = options.hostRef
    this.url = `${options.gatewayBaseUrl.replace(/\/+$/, '')}${SESSION_CATALOG_EVENTS_PATH}`
    this.runOp = options.runOp
    this.getAccessToken = options.getAccessToken
    this.refreshOnUnauthorized = options.refreshOnUnauthorized
    this.redactTitle = options.redactTitle
    this.drainHoldMs = options.drainHoldMs ?? DEFAULT_SESSION_CATALOG_DRAIN_HOLD_MS
    this.maxBodyBytes = options.maxBodyBytes ?? MAX_INGEST_BODY_BYTES
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? (fetch as unknown as SessionCatalogFetch)
    this.now = options.now ?? Date.now
    this.getSnapshotPageWatermarks = options.getSnapshotPageWatermarks ?? (() => undefined)
  }

  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.schedule(0)
  }

  /**
   * Stops scheduling and waits (bounded) for the cycle in flight, so shutdown
   * does not close the store under it. What is unsent stays in the outbox.
   */
  async stop(options: { timeoutMs?: number } = {}): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.inFlight) await raceTimeout(this.inFlight, options.timeoutMs ?? this.requestTimeoutMs)
  }

  getState(): SessionCatalogPublisherState {
    return {
      pendingCount: this.pendingCount,
      pendingSince: this.pendingSince,
      endpointAbsent: this.endpointAbsent,
      lastSuccessAt: this.lastSuccessAt,
    }
  }

  /**
   * Drain gate: hold the host awake while something is waiting to publish,
   * for at most `drainHoldMs` counted from the first cycle that saw a backlog.
   * Freshness only: the outbox survives the suspend, so this must never keep a
   * host up for long, nor at all while nobody serves the endpoint.
   * Synchronous: decides on what the last cycle (or flush) observed, and
   * publishes how long the hold has lasted on the drain-hold gauge.
   */
  wantsHold(now: number): boolean {
    const holding =
      this.pendingCount > 0 &&
      !this.endpointAbsent &&
      this.pendingSince !== null &&
      now - this.pendingSince < this.drainHoldMs
    sessionCatalogDrainHoldSeconds.set(holding ? (now - this.pendingSince!) / 1000 : 0)
    return holding
  }

  /**
   * A write just committed. Brings the next cycle forward, but never closer
   * than the pending cadence to the previous one, so a tool-heavy turn does not
   * turn every write into a POST. Ignored while backing off or while the
   * endpoint is absent: those keep their own retry clocks.
   */
  nudge(): void {
    if (!this.started || this.stopped || this.inFlight || this.timer === null) return
    if (this.backoffMs > 0 || this.endpointAbsent) return
    const dueAt = this.lastCycleStartedAt + SESSION_CATALOG_PENDING_INTERVAL_MS
    this.schedule(Math.max(0, dueAt - this.now()))
  }

  /**
   * Waits for the cycle in flight and runs one more, bounded by `timeoutMs`.
   * The drain uses it after the final checkpoint so the gate decides on a
   * fresh count; on timeout the cycle keeps running in the background.
   *
   * The local count is read first: with control-api hung, the POST never
   * returns within the bound, and the gate must still see the last writes.
   */
  async flushNow(options: { timeoutMs: number }): Promise<void> {
    if (this.stopped) return
    const run = (async () => {
      await this.refreshCounts()
      if (this.inFlight) await this.inFlight
      await this.runCycle()
    })()
    await raceTimeout(run, options.timeoutMs)
  }

  // ─── cycle ─────────────────────────────────────────────────────────────

  private schedule(delayMs: number): void {
    // Before start() only explicit flushes run (the drain, tests).
    if (this.stopped || !this.started) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.runCycle()
    }, delayMs)
    this.timer.unref?.()
  }

  /** Single flight: a caller that finds a cycle running shares it. */
  private runCycle(): Promise<void> {
    if (this.inFlight) return this.inFlight
    // A flush that was reading the local count when stop() arrived must not
    // start a POST afterwards.
    if (this.stopped) return Promise.resolve()
    this.lastCycleStartedAt = this.now()
    this.inFlight = this.cycle()
      .then(outcome => this.scheduleAfter(outcome))
      .finally(() => {
        this.inFlight = null
      })
    return this.inFlight
  }

  private scheduleAfter(outcome: CycleOutcome): void {
    if (outcome === 'backoff') {
      this.backoffMs = Math.min(
        SESSION_CATALOG_MAX_BACKOFF_MS,
        this.backoffMs === 0 ? SESSION_CATALOG_PENDING_INTERVAL_MS : this.backoffMs * 2
      )
      this.schedule(this.backoffMs)
      return
    }
    this.backoffMs = 0
    if (outcome === 'absent') {
      this.schedule(SESSION_CATALOG_ABSENT_RETRY_MS)
      return
    }
    this.schedule(
      this.pendingCount > 0 ? SESSION_CATALOG_PENDING_INTERVAL_MS : SESSION_CATALOG_IDLE_INTERVAL_MS
    )
  }

  /** Never rejects: a failing worker or network backs off like any other failure. */
  private async cycle(): Promise<CycleOutcome> {
    let outcome: CycleOutcome
    try {
      const batch = await this.runOp<CatalogOutboxBatch>({
        kind: 'catalog_outbox_batch',
        limit: OUTBOX_BATCH_LIMIT,
      })
      const events = this.fitBody(batch.hostEpoch, await this.prepare(batch.rows))
      outcome = events.length === 0 ? 'idle' : await this.deliver(batch, events)
    } catch (err) {
      // During shutdown the store closes under a cycle that outlived stop().
      if (!this.stopped) {
        logger.error(
          { hostRef: this.hostRef, code: 'catalog_cycle_failed', errorName: errorName(err) },
          '[SessionCatalogPublisher] publish cycle failed; backing off'
        )
        sessionCatalogPublishTotal.inc({ result: 'retryable' })
      }
      outcome = 'backoff'
    }
    await this.refreshCounts()
    return outcome
  }

  private async refreshCounts(): Promise<void> {
    try {
      const meta = await this.runOp<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })
      this.pendingCount = meta.pending
      if (meta.pending === 0) this.pendingSince = null
      else this.pendingSince ??= this.now()
      sessionCatalogOutboxPending.set(meta.pending)
      sessionCatalogOutboxQuarantined.set(meta.quarantined)
    } catch (err) {
      // Keep the previous counts: the gate stays bounded by pendingSince.
      // After stop() the store may already be closed: that is not a failure.
      if (this.stopped) return
      logger.warn(
        { hostRef: this.hostRef, code: 'catalog_meta_read_failed', errorName: errorName(err) },
        '[SessionCatalogPublisher] could not refresh the outbox counts'
      )
    }
  }

  // ─── preparation ───────────────────────────────────────────────────────

  /**
   * Redacts and validates each row as it will be sent. A title that does not
   * survive redaction travels absent (the session is kept); any other invalid
   * row, or one that does not bind to this host, goes to quarantine.
   */
  private async prepare(rows: readonly CatalogOutboxRow[]): Promise<PreparedEvent[]> {
    const prepared: PreparedEvent[] = []
    for (const row of rows) {
      let event: UnvalidatedCatalogEvent
      try {
        event = catalogEventFromOutboxRow(row)
      } catch {
        // The parse error would quote part of the payload: only the fixed code is logged.
        await this.quarantine(row, 'catalog_payload_unparseable')
        continue
      }
      const preparation = prepareCatalogWire(event, {
        hostRef: this.hostRef,
        redactTitle: this.redactTitle,
      })
      if (!preparation.ok) {
        await this.quarantine(row, preparation.code)
        continue
      }
      if (preparation.titleDropped) sessionCatalogPublishTotal.inc({ result: 'title_dropped' })
      const { wire } = preparation
      prepared.push({ row, wire, bytes: byteLength(JSON.stringify(wire)) })
    }
    return prepared
  }

  /** Longest ascending prefix whose serialized envelope fits the ingest body cap. */
  private fitBody(hostEpoch: string, events: PreparedEvent[]): PreparedEvent[] {
    let size = byteLength(JSON.stringify({ hostEpoch, events: [] }))
    const fitted: PreparedEvent[] = []
    for (const candidate of events) {
      const next = size + candidate.bytes + (fitted.length > 0 ? 1 : 0)
      if (next > this.maxBodyBytes || fitted.length === MAX_INGEST_EVENTS) break
      size = next
      fitted.push(candidate)
    }
    return fitted
  }

  private async quarantine(row: CatalogOutboxRow, code: string): Promise<void> {
    sessionCatalogPublishTotal.inc({ result: 'quarantined' })
    logger.error(
      { hostRef: this.hostRef, version: row.version, kind: row.kind, code },
      '[SessionCatalogPublisher] catalog event quarantined; it stays on the host'
    )
    await this.runOp({
      kind: 'catalog_outbox_quarantine',
      sessionId: row.sessionId,
      version: row.version,
    })
  }

  // ─── delivery ──────────────────────────────────────────────────────────

  /**
   * One POST, and on a per-event rejection a sequential ascending bisection:
   * the lower half is resolved in full before the upper half is sent. Every
   * sub-POST is an ordinary POST: its 200 passes the regression check and its
   * 409 the stale-epoch handling, and either one stops the bisection with the
   * already-confirmed halves acked and the rest untouched.
   */
  private async deliver(batch: CatalogOutboxBatch, events: PreparedEvent[]): Promise<Delivery> {
    const response = await this.post(batch.hostEpoch, events)
    if (response === 'network') return this.backoff('retryable', 'catalog_post_failed')
    const { status } = response
    if (status >= 200 && status < 300) {
      this.endpointAbsent = false
      return this.onProcessed(batch, events, await readJson(response))
    }
    if (status === 403 || status === 404) return this.onForbiddenOrNotFound(status, response)
    if (status === 409) {
      const stale = parseStaleEpochError(await readJson(response))
      if (stale.ok) return this.onStaleEpoch(batch, stale.currentEpochSeq)
      return this.backoff('unexpected_status', 'catalog_unexpected_status', status)
    }
    if (status === 401 || status >= 500 || RETRYABLE_CLIENT_STATUSES.has(status)) {
      return this.backoff('retryable', 'catalog_post_retryable', status)
    }
    if (status === 413 || (await this.isPerEventRejection(status, response))) {
      return this.bisect(batch, events)
    }
    if (status === 400) {
      // Envelope rejection: no event of the batch is at fault, so none is quarantined.
      return this.backoff('envelope_rejected', 'catalog_envelope_rejected', status)
    }
    return this.backoff('unexpected_status', 'catalog_unexpected_status', status)
  }

  private async onForbiddenOrNotFound(
    status: 403 | 404,
    response: { json(): Promise<unknown> }
  ): Promise<Delivery> {
    const body = await readJson(response)
    if (!isCatalogContractError(body)) return this.onEndpointAbsent()
    if (status === 403 && parseBindingMismatchError(body).ok) {
      // Every event was checked against this host before it left, so a binding
      // 403 means the token is bound to another host: no event is at fault.
      // Bisecting would quarantine the whole outbox; backing off delivers it
      // as soon as the token is right. No token refresh: a refreshed token
      // keeps the same host binding, so it would only add a call per cycle.
      return this.backoff('envelope_rejected', 'catalog_host_binding_mismatch', status)
    }
    return this.backoff('envelope_rejected', 'catalog_envelope_rejected', status)
  }

  private async isPerEventRejection(
    status: number,
    response: { json(): Promise<unknown> }
  ): Promise<boolean> {
    if (status !== 400) return false
    const parsed = parseInvalidBatchError(await readJson(response))
    return parsed.ok && parsed.eventIndex !== undefined
  }

  private async bisect(batch: CatalogOutboxBatch, events: PreparedEvent[]): Promise<Delivery> {
    if (events.length === 1) {
      await this.quarantine(events[0]!.row, 'catalog_event_rejected')
      return 'done'
    }
    const middle = Math.ceil(events.length / 2)
    const lower = await this.deliver(batch, events.slice(0, middle))
    if (lower !== 'done') return lower
    return this.deliver(batch, events.slice(middle))
  }

  private async onProcessed(
    batch: CatalogOutboxBatch,
    events: PreparedEvent[],
    body: unknown
  ): Promise<Delivery> {
    const parsed = parseIngestResponse(body)
    if (!parsed.ok) return this.backoff('unexpected_status', 'catalog_invalid_ingest_response')
    // What control-api knows of this epoch is what this state.db sent live,
    // at most the watermark read with some batch, and the snapshot pages this
    // process read, at most their recorded watermark (a page read after this
    // batch was read counts too). A page sent by an earlier process on the
    // same database is at most its durable watermark, so at most this batch's.
    // More than both means this database lost commits it had already sent
    // (restore, or a node crash). The bound is never the current watermark:
    // live writes after a crash would raise it past the lost commits.
    const pageWatermark =
      this.getSnapshotPageWatermarks()?.maxPageWatermarkFor(batch.hostEpoch) ?? 0
    if (parsed.lastAppliedVersion > Math.max(batch.watermark, pageWatermark)) {
      return this.raiseEpoch(epochSeqOf(batch.hostEpoch) + 1, 'applied')
    }
    // Today control-api processes a whole batch and answers with its last
    // version, so this filter keeps every event. It stays because the contract
    // means "processed through": a control-api that processed only a prefix
    // must not get the rest acked off the outbox.
    const pairs = events
      .filter(entry => entry.row.version <= parsed.appliedThroughVersion)
      .map(entry => ({ sessionId: entry.row.sessionId, version: entry.row.version }))
    if (pairs.length > 0) await this.runOp({ kind: 'catalog_outbox_ack', pairs })
    this.lastSuccessAt = this.now()
    sessionCatalogPublishTotal.inc({ result: 'accepted' })
    return 'done'
  }

  private async onStaleEpoch(
    batch: CatalogOutboxBatch,
    currentEpochSeq: number
  ): Promise<Delivery> {
    sessionCatalogPublishTotal.inc({ result: 'stale_epoch' })
    const meta = await this.runOp<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })
    if (meta.hostEpoch !== batch.hostEpoch) {
      // A rebuild rotated the epoch while this batch was in flight.
      sessionCatalogStaleEpochTotal.inc({ action: 'resend' })
      return 'cut'
    }
    sessionCatalogStaleEpochTotal.inc({ action: 'raise' })
    return this.raiseEpoch(currentEpochSeq + 1, 'stale_epoch')
  }

  private async raiseEpoch(minSeq: number, signal: 'applied' | 'stale_epoch'): Promise<Delivery> {
    sessionCatalogRegressionTotal.inc({ signal })
    if (signal === 'applied') sessionCatalogPublishTotal.inc({ result: 'regression' })
    logger.error(
      { hostRef: this.hostRef, code: 'catalog_state_regressed', signal, minSeq },
      '[SessionCatalogPublisher] this state.db is behind control-api; raising the epoch and resending'
    )
    await this.runOp({ kind: 'catalog_epoch_raise', minSeq })
    return 'cut'
  }

  private onEndpointAbsent(): Delivery {
    this.endpointAbsent = true
    sessionCatalogPublishTotal.inc({ result: 'endpoint_absent' })
    if (!this.warned404) {
      this.warned404 = true
      logger.warn(
        { hostRef: this.hostRef, code: 'catalog_endpoint_absent' },
        '[SessionCatalogPublisher] the gateway or control-api predates the session catalog; ' +
          'retrying every 5 min and not holding the drain'
      )
    }
    return 'absent'
  }

  private backoff(result: PublishResult, code: string, status?: number): Delivery {
    sessionCatalogPublishTotal.inc({ result })
    logger.error(
      { hostRef: this.hostRef, code, ...(status !== undefined ? { status } : {}) },
      '[SessionCatalogPublisher] publish failed; backing off without ack'
    )
    return 'backoff'
  }

  /** `network` for a failure before any response (timeout, refused, no token). */
  private async post(
    hostEpoch: string,
    events: PreparedEvent[]
  ): Promise<{ status: number; json(): Promise<unknown> } | 'network'> {
    const body = JSON.stringify({ hostEpoch, events: events.map(entry => entry.wire) })
    try {
      let response = await this.send(body)
      if (response.status === 401 && this.refreshOnUnauthorized) {
        await this.refreshOnUnauthorized()
        response = await this.send(body)
      }
      return response
    } catch {
      return 'network'
    }
  }

  private send(body: string): ReturnType<SessionCatalogFetch> {
    return this.fetchImpl(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.getAccessToken()}`,
      },
      body,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    })
  }
}

async function raceTimeout(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    work.then(
      () => undefined,
      () => undefined
    ),
    new Promise<void>(resolve => {
      timeout = setTimeout(resolve, timeoutMs)
      timeout.unref?.()
    }),
  ])
  clearTimeout(timeout)
}

function epochSeqOf(hostEpoch: string): number {
  const parsed = parseHostEpoch(hostEpoch)
  // The batch epoch comes from catalog_meta, which only ever holds a valid one.
  if (!parsed.ok) throw new Error('catalog batch carries an invalid host epoch')
  return parsed.epochSeqNumber
}

/**
 * Whether a 403/404 body is one of the catalog contract's errors. Without one
 * the endpoint is not there: the gateway answers a route it lacks with its
 * catch-all 403 (an HTML page), and a control-api that predates the route with
 * a 404. control-api's own 403 on these routes always carries the binding
 * error, and its auth failures are 401.
 */
export function isCatalogContractError(body: unknown): boolean {
  return (
    parseBindingMismatchError(body).ok ||
    parseInvalidBatchError(body).ok ||
    parseStaleEpochError(body).ok ||
    parseUnknownNonceError(body).ok
  )
}

async function readJson(response: { json(): Promise<unknown> }): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    // An unreadable body classifies as an unknown answer, which backs off.
    return undefined
  }
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}
