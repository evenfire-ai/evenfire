/**
 * Wire shape of what the catalog emission stored. The SQL projection already
 * writes the event `fields` (plus `sessionKey`), so building the event is only
 * the envelope. The result is unvalidated on purpose: the sender runs the
 * contract validator on it and decides what to quarantine or skip.
 */
import type { CatalogEventKind } from '@clerum/session-catalog-contract'
import type { CatalogOutboxRow } from '../db/worker/protocol'

export interface UnvalidatedCatalogRow {
  version: number
  sessionKey: unknown
  fields: Record<string, unknown>
}

export interface UnvalidatedCatalogEvent extends UnvalidatedCatalogRow {
  kind: CatalogEventKind
}

/** Throws on a payload that is not a JSON object; callers quarantine that row. */
function splitPayload(payload: string): { sessionKey: unknown; fields: Record<string, unknown> } {
  const parsed: unknown = JSON.parse(payload)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('session catalog payload is not a JSON object')
  }
  const { sessionKey, ...fields } = parsed as Record<string, unknown>
  return { sessionKey, fields }
}

export function catalogEventFromOutboxRow(row: CatalogOutboxRow): UnvalidatedCatalogEvent {
  const { sessionKey, fields } = splitPayload(row.payload)
  return { version: row.version, kind: row.kind, sessionKey, fields }
}

/** A snapshot row carries the watermark of the page that read it as its version. */
export function catalogRowFromSnapshot(payload: string, version: number): UnvalidatedCatalogRow {
  const { sessionKey, fields } = splitPayload(payload)
  return { version, sessionKey, fields }
}
