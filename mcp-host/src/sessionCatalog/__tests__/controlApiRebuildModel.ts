/**
 * Trivial model of control-api's rebuild endpoints (poll and the
 * start/rows/end phases), on top of the ingest model so both feeds share one
 * catalog and one epoch. Requests go through the contract's real phase parser
 * and binding check, and every answer is built with the contract's builders,
 * so the shapes are the ones control-api emits. The state rules mirror the
 * rebuild service: register supersedes the active one, three attempts, start
 * idempotent on the same (epoch, version), rows/end bound to the current
 * attempt and epoch, rule R′ per snapshot row, the swap at end, and an end
 * that fails on missing pages.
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
  buildRebuildStartResponse,
  buildStaleEpochError,
  buildUnknownNonceError,
  checkEventBinding,
  parseRebuildPhase,
} from '@clerum/session-catalog-contract'
import type { SessionCatalogFetch } from '../publisher'
import type { SessionCatalogRebuildFetch } from '../rebuilder'
import { ControlApiModel, type ModelResponse } from './controlApiModel'

const PAGE_INDEX = { maxItems: MAX_REBUILD_ROWS } as const

export interface ModelRebuild {
  nonce: string
  status: RebuildStatus
  attempt: number
  snapshotEpoch: string | null
  snapshotVersion: number | null
  pagesReceived: Set<number>
  rowCount: number | null
  error: RebuildError | null
}

export class ControlApiRebuildModel {
  readonly rebuilds: ModelRebuild[] = []
  /** rebuild_mark per catalog row key, set only by snapshot rows. */
  readonly marks = new Map<string, string>()
  /** Users control-api no longer knows: their snapshot rows are dropped. */
  readonly deletedUsers = new Set<string>()
  /** Every rebuild POST body received, in order (parsed phase name and raw). */
  readonly phases: Array<{ phase: string; raw: string }> = []

  constructor(readonly ingest: ControlApiModel) {}

  get tokenHostRef(): string {
    return this.ingest.tokenHostRef
  }

  /** HCC's registration: a new nonce supersedes the active rebuild. */
  register(nonce: string): void {
    if (this.rebuilds.some(r => r.nonce === nonce)) return
    const active = this.active()
    if (active) this.finish(active, 'superseded', 'superseded', null)
    this.rebuilds.push({
      nonce,
      status: 'pending',
      attempt: 0,
      snapshotEpoch: null,
      snapshotVersion: null,
      pagesReceived: new Set(),
      rowCount: null,
      error: null,
    })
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
    if (!active) return { status: 204, body: undefined }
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

    if (phase.phase === 'start') {
      if (!this.isActive(rebuild)) return this.notActive(rebuild)
      if (
        rebuild.status === 'running' &&
        rebuild.snapshotEpoch === phase.hostEpoch &&
        rebuild.snapshotVersion === phase.snapshotVersion
      ) {
        return { status: 200, body: buildRebuildStartResponse({ attempt: rebuild.attempt }) }
      }
      if (rebuild.attempt >= MAX_ATTEMPTS) {
        this.finish(rebuild, 'failed', 'attempts_exhausted', null)
        return this.notActive(rebuild)
      }
      const { dbId, seq } = this.ingest
      if (dbId === phase.dbId && seq !== null && phase.epochSeqNumber < seq) {
        return { status: 409, body: buildStaleEpochError(seq) }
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
        const response =
          answer ?? (init.method === 'GET' ? model.poll() : model.phase(init.body ?? ''))
        net.requests.push({ method: init.method, body: init.body, status: response.status })
        const held = net.beforeRespond?.(init.method, init.body)
        if (held) await Promise.race([held, rejectOnAbort(init.signal)])
        return { status: response.status, json: async () => response.body }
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
