/**
 * Trivial model of control-api's session catalog ingest, used as the far side
 * of the publisher's fetch. The request goes through the contract's real
 * parser and binding check, and every answer is built with the contract's own
 * builders, so the shapes are the ones control-api emits. The state rules
 * mirror the ingest service: epoch follow/adopt/stale, rule R per row, the
 * "no row" rule (a missing row is written only above the last applied version)
 * and the drop of events whose user control-api does not know. The
 * differential suite in control-api runs this model and the real ingest over
 * the same requests and compares answers and state.
 */
import {
  type ParsedCatalogEvent,
  buildBindingMismatchError,
  buildIngestResponse,
  buildInvalidBatchError,
  buildStaleEpochError,
  checkEventBinding,
  parseIngestBatch,
} from '@clerum/session-catalog-contract'
import type { SessionCatalogFetch } from '../publisher'

export interface ModelRow {
  epoch: string
  version: number
  deleted: boolean
  event: ParsedCatalogEvent
}

export interface ModelResponse {
  status: number
  body: unknown
}

export class ControlApiModel {
  dbId: string | null = null
  seq: number | null = null
  lastApplied = 0
  maxKnown = 0
  needsRebuild = false
  readonly rows = new Map<string, ModelRow>()
  /** Users control-api no longer knows: their events and rows are dropped, never written. */
  readonly deletedUsers = new Set<string>()
  /** Every processed (epoch, version), in processing order. */
  readonly processed: Array<{ epoch: string; version: number }> = []
  /** An older rollout of the validator would reject these (version skew). */
  poison: (event: ParsedCatalogEvent) => boolean = () => false

  constructor(public tokenHostRef: string) {}

  static key(event: Pick<ParsedCatalogEvent, 'userId' | 'chatId'>): string {
    return `${event.userId}:${event.chatId}`
  }

  handle(rawBody: string): ModelResponse {
    const parsed = parseIngestBatch(JSON.parse(rawBody))
    if (!parsed.ok) {
      return {
        status: 400,
        body: buildInvalidBatchError({ eventIndex: parsed.eventIndex, reason: parsed.reason }),
      }
    }
    const batch = parsed.batch
    for (const [eventIndex, event] of batch.events.entries()) {
      const binding = checkEventBinding(event, this.tokenHostRef)
      if (binding.ok) continue
      return binding.code === 'fields_mismatch'
        ? { status: 400, body: buildInvalidBatchError({ eventIndex, reason: 'fields_mismatch' }) }
        : { status: 403, body: buildBindingMismatchError(eventIndex) }
    }
    for (const [eventIndex, event] of batch.events.entries()) {
      if (this.poison(event)) {
        return { status: 400, body: buildInvalidBatchError({ eventIndex, reason: 'skew' }) }
      }
    }

    if (this.dbId === null || this.seq === null || this.dbId !== batch.dbId) {
      this.adopt(batch.dbId, batch.epochSeqNumber)
    } else if (batch.epochSeqNumber < this.seq) {
      return { status: 409, body: buildStaleEpochError(this.seq) }
    } else if (batch.epochSeqNumber > this.seq) {
      this.adopt(batch.dbId, batch.epochSeqNumber)
    }

    const lastAppliedAtStart = this.lastApplied
    for (const event of batch.events) {
      const key = ControlApiModel.key(event)
      const row = this.rows.get(key)
      this.processed.push({ epoch: batch.hostEpoch, version: event.version })
      if (this.deletedUsers.has(event.userId)) continue
      if (!row && event.version <= lastAppliedAtStart) continue
      if (row && row.epoch === batch.hostEpoch && event.version <= row.version) continue
      this.rows.set(key, {
        epoch: batch.hostEpoch,
        version: event.version,
        deleted: event.kind === 'delete',
        event,
      })
    }
    const maxVersion = batch.events[batch.events.length - 1]!.version
    this.lastApplied = Math.max(this.lastApplied, maxVersion)
    this.maxKnown = Math.max(this.maxKnown, maxVersion)
    return {
      status: 200,
      body: buildIngestResponse({
        appliedThroughVersion: maxVersion,
        lastAppliedVersion: Math.max(this.lastApplied, this.maxKnown),
      }),
    }
  }

  /** What a rebuild start (or a batch of a newer epoch) does to the host row. */
  adopt(dbId: string, seq: number): void {
    this.dbId = dbId
    this.seq = seq
    this.lastApplied = 0
    this.maxKnown = 0
    this.needsRebuild = true
  }
}

export type Responder = (body: string) => ModelResponse | 'network' | undefined

export interface FakeCatalogFetch {
  fetch: SessionCatalogFetch
  /** Raw bodies, in send order. */
  bodies: string[]
  maxConcurrent: number
  /** One-shot overrides consumed in order; `undefined` lets the model answer. */
  responders: Responder[]
  /** Runs after the model answered and before the response returns (h-pub). */
  beforeRespond?: (body: string) => Promise<void> | void
  authorizations: string[]
}

export function fakeCatalogFetch(model: ControlApiModel): FakeCatalogFetch {
  let inFlight = 0
  const fake: FakeCatalogFetch = {
    bodies: [],
    maxConcurrent: 0,
    responders: [],
    authorizations: [],
    fetch: async (_url, init) => {
      inFlight += 1
      fake.maxConcurrent = Math.max(fake.maxConcurrent, inFlight)
      try {
        fake.bodies.push(init.body)
        fake.authorizations.push(init.headers.authorization ?? '')
        const override = fake.responders.shift()
        const answer = override ? override(init.body) : undefined
        if (answer === 'network') throw new TypeError('fetch failed')
        const response = answer ?? model.handle(init.body)
        await fake.beforeRespond?.(init.body)
        return { status: response.status, json: async () => bodyAsFetchReadsIt(response.body) }
      } finally {
        inFlight -= 1
      }
    },
  }
  return fake
}

/** A string body is raw text, parsed as `fetch` would: an HTML page throws. */
export function bodyAsFetchReadsIt(body: unknown): unknown {
  return typeof body === 'string' ? JSON.parse(body) : body
}

/** Versions of every event of one POST body, in order. */
export function bodyVersions(body: string): number[] {
  return (JSON.parse(body) as { events: Array<{ version: number }> }).events.map(e => e.version)
}

export function bodyEpoch(body: string): string {
  return (JSON.parse(body) as { hostEpoch: string }).hostEpoch
}
