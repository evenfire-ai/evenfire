/**
 * Trivial model of control-api's rebuild endpoints (poll and the
 * start/rows/end phases), on top of the ingest model so both feeds share one
 * catalog and one epoch. Requests go through the contract's real phase parser
 * and binding check, and every answer is built with the contract's builders,
 * so the shapes are the ones control-api emits. The state rules mirror the
 * rebuild service: register supersedes the active one, three attempts, start
 * idempotent on the same (epoch, version), rows/end bound to the current
 * attempt and epoch, rule R′ per snapshot row, the page cap, the swap at end,
 * an end that fails on missing pages, and the absolute deadline counted from
 * registration, applied lazily by the poll, the phases and HCC's status read.
 * The differential suite in control-api runs this model and the real service
 * over the same requests and compares answers and state.
 */
import {
  MAX_ATTEMPTS,
  MAX_REBUILD_ROWS,
  type RebuildError,
  type RebuildStatus,
  buildBindingMismatchError,
  buildInvalidBatchError,
  buildRebuildEndResponse,
  buildRebuildNotActiveError,
  buildRebuildPoll,
  buildRebuildRegisterResponse,
  buildRebuildStartResponse,
  buildRebuildStatusResponse,
  buildStaleEpochError,
  buildUnknownNonceError,
  checkEventBinding,
  parseRebuildPhase,
} from '@clerum/session-catalog-contract'
import type { SessionCatalogFetch } from '../publisher'
import type { SessionCatalogRebuildFetch } from '../rebuilder'
import { ControlApiModel, type ModelResponse, bodyAsFetchReadsIt } from './controlApiModel'

const PAGE_INDEX = { maxItems: MAX_REBUILD_ROWS } as const
/** control-api's default absolute deadline of a rebuild, from registration. */
export const MODEL_REBUILD_TIMEOUT_MS = 20 * 60_000
const MODEL_MAX_PAGES_PER_REBUILD = 10_000

export interface ControlApiRebuildModelOptions {
  /** The clock the deadline is read against; `Date.now` by default. */
  now?: () => number
  timeoutMs?: number
  maxPagesPerRebuild?: number
}

export interface ModelRebuild {
  nonce: string
  status: RebuildStatus
  attempt: number
  snapshotEpoch: string | null
  snapshotVersion: number | null
  pagesReceived: Set<number>
  rowCount: number | null
  error: RebuildError | null
  registeredAt: number
  completedAt: number | null
}

export interface ModelRegisterOutcome {
  created: boolean
  status: RebuildStatus
  latest: { nonce: string; status: RebuildStatus }
}

export class ControlApiRebuildModel {
  readonly rebuilds: ModelRebuild[] = []
  /** rebuild_mark per catalog row key, set only by snapshot rows. */
  readonly marks = new Map<string, string>()
  /** Every rebuild POST body received, in order (parsed phase name and raw). */
  readonly phases: Array<{ phase: string; raw: string }> = []
  private readonly now: () => number
  private readonly timeoutMs: number
  private readonly maxPages: number
  // Registration order is strict even within one millisecond, as the
  // transaction timestamps that order control-api's registrations are.
  private lastRegisteredAt = Number.NEGATIVE_INFINITY
  private lastBackdatedAt = Number.NEGATIVE_INFINITY

  constructor(
    readonly ingest: ControlApiModel,
    options: ControlApiRebuildModelOptions = {}
  ) {
    this.now = options.now ?? Date.now
    this.timeoutMs = options.timeoutMs ?? MODEL_REBUILD_TIMEOUT_MS
    this.maxPages = options.maxPagesPerRebuild ?? MODEL_MAX_PAGES_PER_REBUILD
  }

  get tokenHostRef(): string {
    return this.ingest.tokenHostRef
  }

  /** Users control-api no longer knows: shared with the live ingest. */
  get deletedUsers(): Set<string> {
    return this.ingest.deletedUsers
  }

  /**
   * HCC's registration: idempotent on the nonce, and a new nonce supersedes
   * the active rebuild (even one past its deadline: registration does not
   * apply it).
   */
  register(nonce: string): ModelRegisterOutcome {
    const existing = this.get(nonce)
    if (!existing) {
      const active = this.active()
      if (active) this.finish(active, 'superseded', 'superseded', null)
      this.lastRegisteredAt = Math.max(this.now(), this.lastRegisteredAt + 1)
      this.rebuilds.push({
        nonce,
        status: 'pending',
        attempt: 0,
        snapshotEpoch: null,
        snapshotVersion: null,
        pagesReceived: new Set(),
        rowCount: null,
        error: null,
        registeredAt: this.lastRegisteredAt,
        completedAt: null,
      })
    }
    const latest = this.latest()!
    return {
      created: !existing,
      status: existing ? existing.status : 'pending',
      latest: { nonce: latest.nonce, status: latest.status },
    }
  }

  /** The HCC route's answer to a registration. */
  registerResponse(nonce: string): ModelResponse {
    const outcome = this.register(nonce)
    return {
      status: outcome.created ? 201 : 200,
      body: buildRebuildRegisterResponse({ status: outcome.status, latest: outcome.latest }),
    }
  }

  /**
   * HCC's status read of the latest rebuild: it applies the deadline, so a
   * Host that never comes back still reaches a terminal status.
   */
  status(): ModelResponse {
    const latest = this.latest()
    if (!latest) return { status: 404, body: buildUnknownNonceError() }
    this.expireIfDue(latest)
    return {
      status: 200,
      body: buildRebuildStatusResponse({
        nonce: latest.nonce,
        status: latest.status,
        attempt: latest.attempt,
        rowCount: latest.rowCount,
        error: latest.error,
        completedAt:
          latest.completedAt === null ? null : new Date(latest.completedAt).toISOString(),
        needsRebuild: this.ingest.needsRebuild,
      }),
    }
  }

  /**
   * Moves the registration back to `ms` before now, as if it had been
   * registered earlier. Successive backdates keep their order even within one
   * millisecond, as control-api's statement timestamps do.
   */
  backdate(nonce: string, ms: number): void {
    const rebuild = this.get(nonce)
    if (!rebuild) return
    this.lastBackdatedAt = Math.max(this.now() - ms, this.lastBackdatedAt + 1)
    rebuild.registeredAt = this.lastBackdatedAt
  }

  /** The active rebuild if there is one, else the most recently registered. */
  latest(): ModelRebuild | undefined {
    return (
      this.active() ??
      [...this.rebuilds].sort(
        (a, b) => b.registeredAt - a.registeredAt || (a.nonce < b.nonce ? 1 : -1)
      )[0]
    )
  }

  active(): ModelRebuild | undefined {
    return this.rebuilds.find(r => r.status === 'pending' || r.status === 'running')
  }

  get(nonce: string): ModelRebuild | undefined {
    return this.rebuilds.find(r => r.nonce === nonce)
  }

  currentEpoch(): string | null {
    const { dbId, seq } = this.ingest
    return dbId === null || seq === null ? null : `${dbId}.${seq}`
  }

  poll(): ModelResponse {
    const active = this.active()
    if (active) this.expireIfDue(active)
    if (!active || !this.isActive(active)) return { status: 204, body: undefined }
    return {
      status: 200,
      body: buildRebuildPoll({
        nonce: active.nonce,
        attempt: active.attempt,
        currentEpoch: this.currentEpoch(),
      }),
    }
  }

  phase(rawBody: string): ModelResponse {
    this.phases.push({
      phase: (JSON.parse(rawBody) as { phase?: string }).phase ?? '?',
      raw: rawBody,
    })
    const parsed = parseRebuildPhase(JSON.parse(rawBody))
    if (!parsed.ok) {
      return { status: 400, body: buildInvalidBatchError({ reason: parsed.reason }) }
    }
    const phase = parsed.phase
    const rebuild = this.get(phase.nonce)
    if (!rebuild) return { status: 404, body: buildUnknownNonceError() }

    if (
      phase.phase === 'end' &&
      rebuild.attempt === phase.attempt &&
      (rebuild.status === 'completed' ||
        (rebuild.status === 'failed' && rebuild.error === 'incomplete_pages'))
    ) {
      return this.ended(rebuild)
    }

    this.expireIfDue(rebuild)

    if (phase.phase === 'start') {
      if (!this.isActive(rebuild)) return this.notActive(rebuild)
      if (
        rebuild.status === 'running' &&
        rebuild.snapshotEpoch === phase.hostEpoch &&
        rebuild.snapshotVersion === phase.snapshotVersion
      ) {
        return { status: 200, body: buildRebuildStartResponse({ attempt: rebuild.attempt }) }
      }
      // Same order as applyStart: a start the epoch rule rejects answers
      // stale_epoch without spending the cap; only an accepted start counts.
      const { dbId, seq } = this.ingest
      if (dbId === phase.dbId && seq !== null && phase.epochSeqNumber < seq) {
        return { status: 409, body: buildStaleEpochError(seq) }
      }
      if (rebuild.attempt >= MAX_ATTEMPTS) {
        this.finish(rebuild, 'failed', 'attempts_exhausted', null)
        return this.notActive(rebuild)
      }
      if (dbId !== phase.dbId || seq === null || phase.epochSeqNumber > seq) {
        this.ingest.adopt(phase.dbId, phase.epochSeqNumber)
      }
      rebuild.attempt += 1
      rebuild.status = 'running'
      rebuild.snapshotEpoch = phase.hostEpoch
      rebuild.snapshotVersion = phase.snapshotVersion
      rebuild.pagesReceived = new Set()
      return { status: 200, body: buildRebuildStartResponse({ attempt: rebuild.attempt }) }
    }

    if (rebuild.status !== 'running' || rebuild.attempt !== phase.attempt) {
      return this.notActive(rebuild)
    }
    if (rebuild.snapshotEpoch !== this.currentEpoch()) {
      return { status: 409, body: buildStaleEpochError(this.ingest.seq!) }
    }

    if (phase.phase === 'rows') {
      if (phase.rowError) {
        this.finish(rebuild, 'failed', 'invalid_page', null)
        return {
          status: 400,
          body: buildInvalidBatchError(
            { eventIndex: phase.rowError.rowIndex, reason: phase.rowError.reason },
            PAGE_INDEX
          ),
        }
      }
      for (const [rowIndex, row] of phase.rows.entries()) {
        const binding = checkEventBinding(row, this.tokenHostRef)
        if (binding.ok) continue
        this.finish(rebuild, 'failed', 'invalid_page', null)
        return binding.code === 'fields_mismatch'
          ? {
              status: 400,
              body: buildInvalidBatchError(
                { eventIndex: rowIndex, reason: 'fields_mismatch' },
                PAGE_INDEX
              ),
            }
          : { status: 403, body: buildBindingMismatchError(rowIndex, PAGE_INDEX) }
      }
      const below = phase.rows.findIndex(r => r.version < rebuild.snapshotVersion!)
      if (below >= 0) {
        this.finish(rebuild, 'failed', 'invalid_page', null)
        return {
          status: 400,
          body: buildInvalidBatchError(
            { eventIndex: below, reason: 'version_below_snapshot' },
            PAGE_INDEX
          ),
        }
      }
      if (
        !rebuild.pagesReceived.has(phase.pageSeq) &&
        rebuild.pagesReceived.size >= this.maxPages
      ) {
        this.finish(rebuild, 'failed', 'invalid_page', null)
        return { status: 400, body: buildInvalidBatchError({ reason: 'too_many_pages' }) }
      }
      const mark = `${rebuild.nonce}:${rebuild.attempt}`
      for (const row of phase.rows) {
        if (this.deletedUsers.has(row.userId)) continue
        const key = ControlApiModel.key(row)
        const existing = this.ingest.rows.get(key)
        // R′: the snapshot fields win unless a newer row of the same epoch is stored.
        if (
          !existing ||
          existing.epoch !== rebuild.snapshotEpoch ||
          row.version >= existing.version
        ) {
          this.ingest.rows.set(key, {
            epoch: rebuild.snapshotEpoch!,
            version: row.version,
            deleted: false,
            event: row,
          })
        }
        this.marks.set(key, mark)
        this.ingest.maxKnown = Math.max(this.ingest.maxKnown, row.version)
      }
      rebuild.pagesReceived.add(phase.pageSeq)
      return { status: 204, body: undefined }
    }

    // end
    const pages = rebuild.pagesReceived
    const complete =
      pages.size === phase.pageCount && [...pages].every(p => p >= 0 && p < phase.pageCount)
    if (!complete) {
      this.finish(rebuild, 'failed', 'incomplete_pages', null)
      return this.ended(rebuild)
    }
    const mark = `${rebuild.nonce}:${rebuild.attempt}`
    for (const [key, row] of [...this.ingest.rows.entries()]) {
      const marked = this.marks.get(key) === mark
      if (
        !marked &&
        (row.epoch !== rebuild.snapshotEpoch || row.version <= rebuild.snapshotVersion!)
      ) {
        this.ingest.rows.delete(key)
        this.marks.delete(key)
      }
    }
    for (const [key, row] of [...this.ingest.rows.entries()]) {
      if (
        row.deleted &&
        row.epoch === rebuild.snapshotEpoch &&
        row.version <= this.ingest.lastApplied
      ) {
        this.ingest.rows.delete(key)
        this.marks.delete(key)
      }
    }
    const rowCount = [...this.marks.values()].filter(m => m === mark).length
    this.ingest.needsRebuild = false
    this.finish(rebuild, 'completed', null, rowCount)
    return this.ended(rebuild)
  }

  private expireIfDue(rebuild: ModelRebuild): void {
    if (this.isActive(rebuild) && rebuild.registeredAt < this.now() - this.timeoutMs) {
      this.finish(rebuild, 'failed', 'timeout', null)
    }
  }

  private isActive(rebuild: ModelRebuild): boolean {
    return rebuild.status === 'pending' || rebuild.status === 'running'
  }

  private finish(
    rebuild: ModelRebuild,
    status: 'completed' | 'failed' | 'superseded',
    error: RebuildError | null,
    rowCount: number | null
  ): void {
    rebuild.status = status
    rebuild.error = error
    rebuild.rowCount = rowCount
    rebuild.completedAt = this.now()
  }

  private notActive(rebuild: ModelRebuild): ModelResponse {
    return {
      status: 409,
      body: buildRebuildNotActiveError({ status: rebuild.status, rebuildError: rebuild.error }),
    }
  }

  private ended(rebuild: ModelRebuild): ModelResponse {
    return {
      status: 200,
      body: buildRebuildEndResponse({
        status: rebuild.status as 'completed' | 'failed',
        rowCount: rebuild.rowCount,
        error: rebuild.error,
      }),
    }
  }
}

export type RebuildResponder = (
  method: 'GET' | 'POST',
  body: string | undefined
) => ModelResponse | 'network' | undefined

export interface FakeRebuildNet {
  /** The rebuilder's fetch: GET polls, POST phases. */
  fetch: SessionCatalogRebuildFetch
  /** The publisher's fetch, over the same catalog. */
  publish: SessionCatalogFetch
  /** Every rebuild request, in order. */
  requests: Array<{ method: 'GET' | 'POST'; body?: string; status: number | 'network' }>
  /** One-shot overrides consumed in order; `undefined` lets the model answer. */
  responders: RebuildResponder[]
  /** Runs before the model sees the request (what reached control-api first). */
  beforeAnswer?: (method: 'GET' | 'POST', body: string | undefined) => Promise<void> | void
  /** Runs after the model answered and before the response returns. */
  beforeRespond?: (method: 'GET' | 'POST', body: string | undefined) => Promise<void> | void
  maxConcurrent: number
}

export function fakeRebuildNet(model: ControlApiRebuildModel): FakeRebuildNet {
  let inFlight = 0
  const net: FakeRebuildNet = {
    requests: [],
    responders: [],
    maxConcurrent: 0,
    fetch: async (_url, init) => {
      inFlight += 1
      net.maxConcurrent = Math.max(net.maxConcurrent, inFlight)
      try {
        if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError')
        const override = net.responders.shift()
        const answer = override ? override(init.method, init.body) : undefined
        if (answer === 'network') {
          net.requests.push({ method: init.method, body: init.body, status: 'network' })
          throw new TypeError('fetch failed')
        }
        if (answer === undefined) await net.beforeAnswer?.(init.method, init.body)
        const response =
          answer ?? (init.method === 'GET' ? model.poll() : model.phase(init.body ?? ''))
        net.requests.push({ method: init.method, body: init.body, status: response.status })
        const held = net.beforeRespond?.(init.method, init.body)
        if (held) await Promise.race([held, rejectOnAbort(init.signal)])
        return { status: response.status, json: async () => bodyAsFetchReadsIt(response.body) }
      } finally {
        inFlight -= 1
      }
    },
    publish: async (_url, init) => {
      const response = model.ingest.handle(init.body)
      return { status: response.status, json: async () => response.body }
    },
  }
  return net
}

/** Phase bodies the rebuilder sent, parsed, in order. */
export function sentPhases(net: FakeRebuildNet): Array<Record<string, unknown>> {
  return net.requests
    .filter(r => r.method === 'POST' && r.body !== undefined)
    .map(r => JSON.parse(r.body!) as Record<string, unknown>)
}

/** Like a real fetch: an aborted request rejects even while the server holds it. */
function rejectOnAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (!signal) return
    const fail = () => reject(new DOMException('aborted', 'AbortError'))
    if (signal.aborted) fail()
    else signal.addEventListener('abort', fail, { once: true })
  })
}
