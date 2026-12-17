/**
 * Session catalog rebuilder: the host side of a rebuild that an operator
 * requested on the Host and control-api registered. It polls control-api for
 * the active nonce and runs it as start → rows → end, sending a snapshot of
 * every rpc session read straight from `sessions`.
 *
 * Rules the server side depends on:
 * - Every start rotates the epoch, above the seq control-api showed in the
 *   poll when the database identity matches, so a state.db that fell behind
 *   can never present the seq of another timeline. A retry after a transient
 *   failure resends the same (epoch, version) pair, which control-api answers
 *   idempotently with the same attempt.
 * - Each snapshot row carries the watermark of the transaction that read its
 *   page as its version, so a live event older than the row cannot win.
 * - The page cursor is the last raw row read: rows left out because they cannot
 *   leave the host never cut or repeat the walk.
 * - A page split to fit the body cap is split once; a retry resends the same
 *   bytes under the same pageSeq.
 *
 * A start only happens while the heartbeat is active: a draining or drained
 * pod is about to die, and a running rebuild with no owner would only close at
 * the absolute deadline. The drain hold is anchored to the first start of a
 * nonce in this process, so abandons and restarts do not reopen it.
 *
 * Logs carry the host, nonce, attempt, pageSeq and fixed codes; never a title,
 * a session key or a row. Rebuilding is not activity: the heartbeat's idle
 * clock is never touched.
 */
import {
  type CatalogRowV1,
  MAX_INGEST_BODY_BYTES,
  MAX_REBUILD_ROWS,
  parseBindingMismatchError,
  parseHostEpoch,
  parseInvalidBatchError,
  parseRebuildEndResponse,
  parseRebuildNotActiveError,
  parseRebuildPoll,
  parseRebuildStartResponse,
  parseStaleEpochError,
  parseUnknownNonceError,
  serializeRebuildPhase,
} from '@clerum/session-catalog-contract'
import type {
  CatalogMetaSnapshot,
  CatalogRebuildBegin,
  CatalogSnapshotPage,
  WorkerOp,
} from '../db/worker/protocol'
import type { HostLifecycleState } from '../lifecycle/statelessHeartbeat'
import { logger } from '../logger'
import {
  type RebuildPhaseLabel,
  type RebuildPhaseResult,
  sessionCatalogRebuildRowsSkippedTotal,
  sessionCatalogRebuildTotal,
} from './metrics'
import { catalogRowFromSnapshot } from './outboxEvent'
import { isCatalogContractError } from './publisher'
import { prepareCatalogWire } from './wire'

export const SESSION_CATALOG_REBUILD_PATH = '/api/v1/mcp-host/session-catalog/rebuild'
export const DEFAULT_SESSION_CATALOG_REBUILD_HOLD_MS = 900_000
export const DEFAULT_SESSION_CATALOG_REBUILD_POLL_MS = 60_000
export const SESSION_CATALOG_SNAPSHOT_PAGE_LIMIT = 200
const RETRY_BASE_MS = 1_000
const RETRY_MAX_MS = 60_000
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const RETRYABLE_CLIENT_STATUSES = new Set([408, 425, 429])
// A page index in a rebuild error points into a page, which holds more rows
// than an ingest batch holds events.
const PAGE_INDEX = { maxItems: MAX_REBUILD_ROWS } as const

/** Structural fetch so tests inject a fake without DOM lib types. */
export type SessionCatalogRebuildFetch = (
  url: string,
  init: {
    method: 'GET' | 'POST'
    headers: Record<string, string>
    body?: string
    signal?: AbortSignal
  }
) => Promise<{ status: number; json(): Promise<unknown> }>

export interface SessionCatalogRebuilderOptions {
  /** CLERUM_HOST_NAME: every snapshot row must bind to it before it leaves the host. */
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
  /** The stateless heartbeat state; a host without one is always active. */
  getLifecycleState: () => HostLifecycleState
  holdMs?: number
  pollIntervalMs?: number
  /** Phase body cap; the ingest cap of the contract by default, as the gateway enforces. */
  maxBodyBytes?: number
  requestTimeoutMs?: number
  fetchImpl?: SessionCatalogRebuildFetch
  now?: () => number
  /** Waits between retries; resolves early when the signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/**
 * What the publisher's regression check reads of the snapshot pages this
 * process read (the bound of C4 step 4).
 */
export interface SnapshotPageWatermarks {
  /**
   * The highest page watermark read for `hostEpoch`, or undefined. Drops the
   * entries of lower epochs first: the epochs of the batches never go down,
   * and an entry is dropped only once no batch can still ask for it.
   */
  maxPageWatermarkFor(hostEpoch: string): number | undefined
}

/** The pair of the current attempt; set by the epoch rotation, cleared when the run ends. */
interface ActiveRebuild {
  nonce: string
  hostEpoch: string
  snapshotVersion: number
  attempt: number | null
}

interface RunningRebuild {
  nonce: string
  controller: AbortController
  done: Promise<void>
}

/** How a run ended, for the log and for tests. */
export type RebuildRunOutcome =
  | 'completed'
  | 'failed'
  /** control-api closed it, moved the epoch on, or does not know the nonce. */
  | 'aborted'
  /** A 400/403/413: this process never starts the nonce again. */
  | 'rejected'
  /** Transient failures outlasted the drain hold. */
  | 'abandoned'
  /** A newer nonce, a 204 or stop() cancelled it. */
  | 'cancelled'
  /** Not started: the heartbeat is draining or drained. */
  | 'not_active'

type Answer = { status: number; body: unknown }

/** A phase POST that will not succeed in this run. */
class RunStop extends Error {
  constructor(readonly outcome: RebuildRunOutcome) {
    super(outcome)
  }
}

type PhaseName = Exclude<RebuildPhaseLabel, 'run'>

function countPhase(phase: PhaseName, result: RebuildPhaseResult): void {
  sessionCatalogRebuildTotal.inc({ phase, result })
}

function countRun(outcome: RebuildRunOutcome): void {
  sessionCatalogRebuildTotal.inc({ phase: 'run', result: outcome })
}

export class SessionCatalogRebuilder implements SnapshotPageWatermarks {
  private readonly hostRef: string
  private readonly url: string
  private readonly runOp: <T>(op: WorkerOp) => Promise<T>
  private readonly getAccessToken: () => string
  private readonly refreshOnUnauthorized?: () => Promise<void>
  private readonly redactTitle: (title: string) => string
  private readonly getLifecycleState: () => HostLifecycleState
  private readonly holdMs: number
  private readonly pollIntervalMs: number
  private readonly maxBodyBytes: number
  private readonly requestTimeoutMs: number
  private readonly fetchImpl: SessionCatalogRebuildFetch
  private readonly now: () => number
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>

  private active: ActiveRebuild | null = null
  private running: RunningRebuild | null = null
  /** Survives `active`: the hold window of a nonce opens once per process. */
  private readonly firstStartAtByNonce = new Map<string, number>()
  private readonly abortedNonces = new Set<string>()
  private lastOutcome: { nonce: string; outcome: RebuildRunOutcome } | null = null
  /**
   * The highest watermark of a snapshot page read per epoch, raised when the
   * page is read and before it is posted. control-api counts a page's
   * watermark in the lastAppliedVersion it reports, and the page may be read
   * after a batch the publisher has in flight: without this bound that batch's
   * 200 looks like a database that lost commits. Kept apart from `active` so
   * a page posted by a run that ended or aborted still counts.
   */
  private readonly maxPageWatermarkRead = new Map<string, number>()
  private warnedAbsent = false

  private started = false
  private stopped = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private pollInFlight: Promise<void> | null = null

  constructor(options: SessionCatalogRebuilderOptions) {
    if (!options.hostRef.trim()) {
      throw new Error('[SessionCatalogRebuilder] hostRef must be non-empty (CLERUM_HOST_NAME)')
    }
    if (!options.gatewayBaseUrl.trim()) {
      throw new Error('[SessionCatalogRebuilder] gatewayBaseUrl must be non-empty')
    }
    this.hostRef = options.hostRef
    this.url = `${options.gatewayBaseUrl.replace(/\/+$/, '')}${SESSION_CATALOG_REBUILD_PATH}`
    this.runOp = options.runOp
    this.getAccessToken = options.getAccessToken
    this.refreshOnUnauthorized = options.refreshOnUnauthorized
    this.redactTitle = options.redactTitle
    this.getLifecycleState = options.getLifecycleState
    this.holdMs = options.holdMs ?? DEFAULT_SESSION_CATALOG_REBUILD_HOLD_MS
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_SESSION_CATALOG_REBUILD_POLL_MS
    this.maxBodyBytes = options.maxBodyBytes ?? MAX_INGEST_BODY_BYTES
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
    this.fetchImpl = options.fetchImpl ?? (fetch as unknown as SessionCatalogRebuildFetch)
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? abortableSleep
  }

  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.schedule(0)
  }

  /** Stops polling and cancels the run in flight, waiting for it (bounded). */
  async stop(options: { timeoutMs?: number } = {}): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const running = this.running
    running?.controller.abort()
    const waits = [this.pollInFlight, running?.done].filter(Boolean) as Array<Promise<void>>
    if (waits.length > 0) {
      await raceTimeout(Promise.all(waits), options.timeoutMs ?? this.requestTimeoutMs)
    }
  }

  /**
   * Drain gate: hold the host awake while a rebuild that started here runs,
   * for at most `holdMs` from the first start of that nonce in this process.
   * Synchronous: reads only memory.
   */
  wantsHold(now: number): boolean {
    if (!this.active) return false
    const anchor = this.firstStartAtByNonce.get(this.active.nonce)
    return anchor !== undefined && now - anchor < this.holdMs
  }

  maxPageWatermarkFor(hostEpoch: string): number | undefined {
    const asked = parseHostEpoch(hostEpoch)
    if (asked.ok) {
      for (const key of this.maxPageWatermarkRead.keys()) {
        const held = parseHostEpoch(key)
        if (held.ok && held.epochSeqNumber < asked.epochSeqNumber) {
          this.maxPageWatermarkRead.delete(key)
        }
      }
    }
    return this.maxPageWatermarkRead.get(hostEpoch)
  }

  /** The last run that ended, for tests and diagnostics. */
  getLastOutcome(): { nonce: string; outcome: RebuildRunOutcome } | null {
    return this.lastOutcome
  }

  /**
   * One poll, then the run it starts (if any) to its end. Tests drive the
   * rebuilder with this; production polls on the timer.
   */
  async pollNow(): Promise<void> {
    await this.poll()
    await this.running?.done
  }

  // ─── poll ──────────────────────────────────────────────────────────────

  private schedule(delayMs: number): void {
    if (this.stopped || !this.started) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.poll().finally(() => this.schedule(this.pollIntervalMs))
    }, delayMs)
    this.timer.unref?.()
  }

  /** Single flight: a caller that finds a poll running shares it. Never rejects. */
  private poll(): Promise<void> {
    if (this.pollInFlight) return this.pollInFlight
    if (this.stopped) return Promise.resolve()
    this.pollInFlight = this.pollOnce()
      .catch(err => {
        logger.warn(
          { hostRef: this.hostRef, code: 'catalog_rebuild_poll_failed', errorName: errorName(err) },
          '[SessionCatalogRebuilder] rebuild poll failed; retrying on the next poll'
        )
      })
      .finally(() => {
        this.pollInFlight = null
      })
    return this.pollInFlight
  }

  private async pollOnce(): Promise<void> {
    const answer = await this.request('GET', undefined, AbortSignal.timeout(this.requestTimeoutMs))
    if (this.stopped) return
    if (answer.status === 204) {
      // Nothing to run: whatever ran here is closed, and a nonce that left
      // the active set never comes back.
      this.firstStartAtByNonce.clear()
      await this.cancelRunning()
      return
    }
    if ((answer.status === 403 || answer.status === 404) && !isCatalogContractError(answer.body)) {
      if (!this.warnedAbsent) {
        this.warnedAbsent = true
        logger.warn(
          { hostRef: this.hostRef, code: 'catalog_rebuild_endpoint_absent' },
          '[SessionCatalogRebuilder] the gateway or control-api predates the session catalog rebuild'
        )
      }
      return
    }
    if (answer.status !== 200) {
      logger.warn(
        { hostRef: this.hostRef, code: 'catalog_rebuild_poll_status', status: answer.status },
        '[SessionCatalogRebuilder] unexpected rebuild poll answer; retrying on the next poll'
      )
      return
    }
    const poll = parseRebuildPoll(answer.body)
    if (!poll.ok) {
      logger.warn(
        { hostRef: this.hostRef, code: 'catalog_rebuild_poll_invalid', reason: poll.reason },
        '[SessionCatalogRebuilder] invalid rebuild poll answer; retrying on the next poll'
      )
      return
    }
    for (const nonce of [...this.firstStartAtByNonce.keys()]) {
      if (nonce !== poll.nonce) this.firstStartAtByNonce.delete(nonce)
    }
    if (this.running?.nonce === poll.nonce) return
    await this.cancelRunning()
    if (this.stopped) return
    if (this.abortedNonces.has(poll.nonce)) return
    this.launch(poll.nonce, poll.currentEpoch)
  }

  private async cancelRunning(): Promise<void> {
    const running = this.running
    if (!running) return
    running.controller.abort()
    await running.done
  }

  private launch(nonce: string, currentEpoch: string | null): void {
    const controller = new AbortController()
    const running: RunningRebuild = {
      nonce,
      controller,
      done: this.run(nonce, currentEpoch, controller.signal)
        .then(outcome => this.finishRun(nonce, outcome))
        .catch(err => {
          logger.error(
            {
              hostRef: this.hostRef,
              nonce,
              code: 'catalog_rebuild_failed',
              errorName: errorName(err),
            },
            '[SessionCatalogRebuilder] rebuild run failed; the next poll may start it again'
          )
          this.finishRun(nonce, 'abandoned')
        })
        .finally(() => {
          if (this.running === running) this.running = null
          if (this.active?.nonce === nonce) this.active = null
        }),
    }
    this.running = running
  }

  private finishRun(nonce: string, outcome: RebuildRunOutcome): void {
    this.lastOutcome = { nonce, outcome }
    countRun(outcome)
    if (outcome === 'rejected') this.abortedNonces.add(nonce)
    // A draining host skips every poll until it dies or comes back: not a fault.
    const level =
      outcome === 'completed' || outcome === 'cancelled' || outcome === 'not_active'
        ? 'info'
        : 'warn'
    logger[level](
      { hostRef: this.hostRef, nonce, attempt: this.active?.attempt ?? null, outcome },
      '[SessionCatalogRebuilder] rebuild run ended'
    )
  }

  // ─── run ───────────────────────────────────────────────────────────────

  private async run(
    nonce: string,
    currentEpoch: string | null,
    signal: AbortSignal
  ): Promise<RebuildRunOutcome> {
    if (this.getLifecycleState() !== 'active') return 'not_active'
    try {
      const minSeq = await this.minSeqFor(currentEpoch)
      if (signal.aborted) return 'cancelled'
      // Read again after the last await before the rotation: a drain that
      // started meanwhile must not get a rebuild without an owner. Never after
      // `begin`: the epoch is rotated and the hold armed, so the run finishes
      // under the hold rather than leave a rotated epoch with no start.
      if (this.getLifecycleState() !== 'active') return 'not_active'
      const begun = await this.runOp<CatalogRebuildBegin>({
        kind: 'catalog_rebuild_begin',
        ...(minSeq !== undefined ? { minSeq } : {}),
      })
      if (!this.firstStartAtByNonce.has(nonce)) this.firstStartAtByNonce.set(nonce, this.now())
      this.active = {
        nonce,
        hostEpoch: begun.hostEpoch,
        snapshotVersion: begun.snapshotVersion,
        attempt: null,
      }
      const deadline = this.firstStartAtByNonce.get(nonce)! + this.holdMs

      const started = await this.postPhase(
        serializeRebuildPhase({
          phase: 'start',
          nonce,
          hostEpoch: begun.hostEpoch,
          snapshotVersion: begun.snapshotVersion,
        }),
        deadline,
        signal,
        'start'
      )
      const startResponse = parseRebuildStartResponse(started.body)
      if (!startResponse.ok) return this.unexpected('start', started.status)
      const attempt = startResponse.attempt
      this.active.attempt = attempt

      const pageCount = await this.sendSnapshot(nonce, begun.hostEpoch, attempt, deadline, signal)

      const ended = await this.postPhase(
        serializeRebuildPhase({ phase: 'end', nonce, attempt, pageCount }),
        deadline,
        signal,
        'end'
      )
      const endResponse = parseRebuildEndResponse(ended.body)
      if (!endResponse.ok) return this.unexpected('end', ended.status)
      logger.info(
        {
          hostRef: this.hostRef,
          nonce,
          attempt,
          pageCount,
          status: endResponse.status,
          rowCount: endResponse.rowCount,
          error: endResponse.error,
        },
        '[SessionCatalogRebuilder] rebuild ended'
      )
      return endResponse.status === 'completed' ? 'completed' : 'failed'
    } catch (err) {
      if (signal.aborted) return 'cancelled'
      if (err instanceof RunStop) return err.outcome
      throw err
    }
  }

  /**
   * `S + 1` when control-api's current epoch belongs to this database: the
   * rotation then lands above it even when this state.db fell behind.
   */
  private async minSeqFor(currentEpoch: string | null): Promise<number | undefined> {
    if (currentEpoch === null) return undefined
    const shown = parseHostEpoch(currentEpoch)
    if (!shown.ok) return undefined
    const meta = await this.runOp<CatalogMetaSnapshot>({ kind: 'catalog_meta_read' })
    const local = parseHostEpoch(meta.hostEpoch)
    if (!local.ok || local.dbId !== shown.dbId) return undefined
    return shown.epochSeqNumber + 1
  }

  /** Sends every snapshot page and returns how many pageSeq were sent. */
  private async sendSnapshot(
    nonce: string,
    hostEpoch: string,
    attempt: number,
    deadline: number,
    signal: AbortSignal
  ): Promise<number> {
    let pageSeq = 0
    let afterSessionId: string | undefined
    for (;;) {
      if (signal.aborted) throw new RunStop('cancelled')
      const page = await this.runOp<CatalogSnapshotPage>({
        kind: 'catalog_snapshot_page',
        limit: SESSION_CATALOG_SNAPSHOT_PAGE_LIMIT,
        ...(afterSessionId !== undefined ? { afterSessionId } : {}),
      })
      // A read with no rows sends no page: zero rpc sessions end with
      // pageCount 0. A page whose rows were all left out is still sent, empty.
      if (page.rawCount === 0) return pageSeq
      this.maxPageWatermarkRead.set(
        hostEpoch,
        Math.max(this.maxPageWatermarkRead.get(hostEpoch) ?? 0, page.watermark)
      )
      const rows = this.prepareRows(page)
      // Split once: a retry resends these exact bodies.
      for (const chunk of this.splitPage(nonce, attempt, pageSeq, rows)) {
        await this.postPhase(chunk.body, deadline, signal, 'rows', chunk.pageSeq)
        pageSeq = chunk.pageSeq + 1
      }
      if (page.rawCount < SESSION_CATALOG_SNAPSHOT_PAGE_LIMIT || page.lastSessionId === null) {
        return pageSeq
      }
      afterSessionId = page.lastSessionId
    }
  }

  private prepareRows(page: CatalogSnapshotPage): CatalogRowV1[] {
    const rows: CatalogRowV1[] = []
    for (const raw of page.rows) {
      let candidate
      try {
        candidate = catalogRowFromSnapshot(raw.payload, page.watermark)
      } catch {
        // The parse error would quote part of the payload: only the fixed code is counted.
        sessionCatalogRebuildRowsSkippedTotal.inc({ reason: 'payload_unparseable' })
        continue
      }
      const prepared = prepareCatalogWire(candidate, {
        hostRef: this.hostRef,
        redactTitle: this.redactTitle,
      })
      if (!prepared.ok) {
        // Left out of the page, so the swap removes it from the catalog.
        sessionCatalogRebuildRowsSkippedTotal.inc({ reason: prepared.code })
        continue
      }
      rows.push(prepared.wire as unknown as CatalogRowV1)
    }
    return rows
  }

  /**
   * One body per pageSeq, each within the body cap with its envelope. The
   * envelope is measured with the widest pageSeq, so a chunk never grows past
   * the cap once its real number is known.
   */
  private splitPage(
    nonce: string,
    attempt: number,
    firstPageSeq: number,
    rows: CatalogRowV1[]
  ): Array<{ pageSeq: number; body: string }> {
    const envelope = byteLength(
      JSON.stringify({ phase: 'rows', nonce, attempt, pageSeq: 2_147_483_647, rows: [] })
    )
    const chunks: CatalogRowV1[][] = []
    let current: CatalogRowV1[] = []
    let size = envelope
    for (const row of rows) {
      const rowBytes = byteLength(JSON.stringify(row))
      if (envelope + rowBytes > this.maxBodyBytes) {
        sessionCatalogRebuildRowsSkippedTotal.inc({ reason: 'too_large' })
        continue
      }
      const next = size + rowBytes + (current.length > 0 ? 1 : 0)
      if (current.length > 0 && (next > this.maxBodyBytes || current.length === MAX_REBUILD_ROWS)) {
        chunks.push(current)
        current = []
        size = envelope
      }
      size += rowBytes + (current.length > 0 ? 1 : 0)
      current.push(row)
    }
    chunks.push(current)
    return chunks.map((chunk, index) => {
      const pageSeq = firstPageSeq + index
      return {
        pageSeq,
        body: JSON.stringify(
          serializeRebuildPhase({ phase: 'rows', nonce, attempt, pageSeq, rows: chunk })
        ),
      }
    })
  }

  // ─── transport ─────────────────────────────────────────────────────────

  /**
   * POSTs one phase body until it is accepted, retrying transient failures
   * with backoff for as long as the hold window lasts. Anything else ends the
   * run: control-api already moved the rebuild where it belongs.
   */
  private async postPhase(
    phase: object | string,
    deadline: number,
    signal: AbortSignal,
    name: PhaseName,
    pageSeq?: number
  ): Promise<Answer> {
    const body = typeof phase === 'string' ? phase : JSON.stringify(phase)
    let delay = RETRY_BASE_MS
    for (;;) {
      if (signal.aborted) throw new RunStop('cancelled')
      let answer: Answer | 'network'
      try {
        answer = await this.request('POST', body, combine(signal, this.requestTimeoutMs))
      } catch {
        if (signal.aborted) throw new RunStop('cancelled')
        answer = 'network'
      }
      if (answer !== 'network') {
        if (answer.status >= 200 && answer.status < 300) {
          countPhase(name, 'accepted')
          return answer
        }
        if (!isTransient(answer.status)) throw this.classify(answer, name, pageSeq)
      }
      if (this.now() + delay >= deadline) {
        logger.warn(
          {
            hostRef: this.hostRef,
            nonce: this.active?.nonce,
            phase: name,
            pageSeq,
            code: 'catalog_rebuild_abandoned',
            ...(answer !== 'network' ? { status: answer.status } : {}),
          },
          '[SessionCatalogRebuilder] transient failures outlasted the drain hold; abandoning'
        )
        throw new RunStop('abandoned')
      }
      // Counted only when it is retried: the abandoning answer counts as the run's outcome.
      countPhase(name, 'retryable')
      await this.sleep(delay, signal)
      delay = Math.min(RETRY_MAX_MS, delay * 2)
    }
  }

  private classify(answer: Answer, phase: PhaseName, pageSeq: number | undefined): RunStop {
    const stop = this.classifyAnswer(answer, phase, pageSeq)
    countPhase(phase, stop.result)
    return new RunStop(stop.outcome)
  }

  private classifyAnswer(
    answer: Answer,
    phase: PhaseName,
    pageSeq: number | undefined
  ): { outcome: RebuildRunOutcome; result: RebuildPhaseResult } {
    const context = { hostRef: this.hostRef, nonce: this.active?.nonce, phase, pageSeq }
    const { status, body } = answer
    if (status === 409) {
      const notActive = parseRebuildNotActiveError(body)
      if (notActive.ok) {
        logger.info(
          { ...context, code: 'rebuild_not_active', status: notActive.status },
          '[SessionCatalogRebuilder] the rebuild is no longer active here; stopping'
        )
        return { outcome: 'aborted', result: 'not_active' }
      }
      const stale = parseStaleEpochError(body)
      if (stale.ok) {
        logger.info(
          { ...context, code: 'stale_epoch', currentEpochSeq: stale.currentEpochSeq },
          '[SessionCatalogRebuilder] the epoch moved on; the next poll rotates above it'
        )
        return { outcome: 'aborted', result: 'stale_epoch' }
      }
    }
    if (status === 404 && parseUnknownNonceError(body).ok) {
      logger.info({ ...context, code: 'unknown_nonce' }, '[SessionCatalogRebuilder] unknown nonce')
      return { outcome: 'aborted', result: 'unknown_nonce' }
    }
    if (status === 400 || status === 403 || status === 413) {
      // control-api already failed the rebuild (invalid_page) when the
      // rejection is its own; a gateway 413 is closed by the absolute deadline.
      const invalid = parseInvalidBatchError(body, PAGE_INDEX)
      const binding = parseBindingMismatchError(body, PAGE_INDEX)
      logger.error(
        {
          ...context,
          status,
          code: invalid.ok
            ? (invalid.reason ?? invalid.error)
            : binding.ok
              ? binding.error
              : 'catalog_rebuild_rejected',
          rowIndex: invalid.ok ? invalid.eventIndex : binding.ok ? binding.eventIndex : undefined,
        },
        '[SessionCatalogRebuilder] control-api rejected a rebuild phase; not starting this nonce again'
      )
      return { outcome: 'rejected', result: 'rejected' }
    }
    logger.error(
      { ...context, status, code: 'catalog_rebuild_unexpected_status' },
      '[SessionCatalogRebuilder] unexpected rebuild answer; stopping this run'
    )
    return { outcome: 'aborted', result: 'unexpected_status' }
  }

  private unexpected(phase: string, status: number): RebuildRunOutcome {
    logger.error(
      { hostRef: this.hostRef, phase, status, code: 'catalog_rebuild_invalid_response' },
      '[SessionCatalogRebuilder] invalid rebuild answer; stopping this run'
    )
    return 'aborted'
  }

  /** One request, refreshing the token once on a 401. Throws on network failure. */
  private async request(
    method: 'GET' | 'POST',
    body: string | undefined,
    signal: AbortSignal
  ): Promise<Answer> {
    let response = await this.send(method, body, signal)
    if (response.status === 401 && this.refreshOnUnauthorized) {
      await this.refreshOnUnauthorized()
      response = await this.send(method, body, signal)
    }
    return { status: response.status, body: await readJson(response) }
  }

  private send(
    method: 'GET' | 'POST',
    body: string | undefined,
    signal: AbortSignal
  ): ReturnType<SessionCatalogRebuildFetch> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.getAccessToken()}`,
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    return this.fetchImpl(this.url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal,
    })
  }
}

function isTransient(status: number): boolean {
  return status === 401 || status >= 500 || RETRYABLE_CLIENT_STATUSES.has(status)
}

function combine(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(done, ms)
    timer.unref?.()
    signal.addEventListener('abort', done, { once: true })
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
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

async function readJson(response: { status: number; json(): Promise<unknown> }): Promise<unknown> {
  if (response.status === 204) return undefined
  try {
    return await response.json()
  } catch {
    // An unreadable body classifies as an unknown answer.
    return undefined
  }
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}
