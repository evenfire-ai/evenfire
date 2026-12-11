/**
 * The single rule for what of a stored catalog projection may leave the host,
 * shared by the live publisher (outbox events) and the rebuilder (snapshot
 * rows): contract fields only, the title redacted, the result validated with
 * the shared contract and bound to this host. A title that does not survive
 * redaction or validation travels absent, so the session is kept. A
 * `pendingConnect` the contract drops travels absent too, and is removed
 * before the title is ever considered: an optional hint must not cost the
 * title. Anything else invalid does not leave the host.
 */
import {
  type CatalogDeleteFieldsV1,
  type CatalogEventKind,
  type CatalogFieldsV1,
  type ValidateCatalogEventResult,
  checkEventBinding,
  validateCatalogEvent,
  validateCatalogRow,
} from '@clerum/session-catalog-contract'
import { logger } from '../logger'
import { sessionCatalogPendingConnectDroppedTotal } from './metrics'
import type { UnvalidatedCatalogRow } from './outboxEvent'

// Only what the contract defines leaves the host: a column added to the
// stored projection later must not ride along unnoticed.
const UPSERT_FIELDS = [
  'hostRef',
  'userId',
  'chatId',
  'title',
  'startedAt',
  'lastActivityAt',
  'turnCount',
  'messageCount',
  'state',
  'activeTaskId',
  'pendingApproval',
  'pendingConnect',
] as const satisfies ReadonlyArray<keyof CatalogFieldsV1>
const DELETE_FIELDS = [
  'hostRef',
  'userId',
  'chatId',
  'startedAt',
  'lastActivityAt',
] as const satisfies ReadonlyArray<keyof CatalogDeleteFieldsV1>

// A field added to the contract must be added above, or this stops compiling.
type MissingFields<All, Listed> = Exclude<keyof All, Listed>
const upsertFieldsComplete: MissingFields<
  CatalogFieldsV1,
  (typeof UPSERT_FIELDS)[number]
> extends never
  ? true
  : never = true
const deleteFieldsComplete: MissingFields<
  CatalogDeleteFieldsV1,
  (typeof DELETE_FIELDS)[number]
> extends never
  ? true
  : never = true
void upsertFieldsComplete
void deleteFieldsComplete

/** An outbox event carries its `kind`; a snapshot row is always a full upsert projection. */
export interface WireCandidate extends UnvalidatedCatalogRow {
  kind?: CatalogEventKind
}

export interface WireShape {
  version: number
  kind?: CatalogEventKind
  sessionKey: unknown
  fields: Record<string, unknown>
}

export type WirePreparation =
  | { ok: true; wire: WireShape; titleDropped: boolean }
  /** `code` is a fixed reason code, never data from the row. */
  | { ok: false; code: string }

export function prepareCatalogWire(
  candidate: WireCandidate,
  options: { hostRef: string; redactTitle: (title: string) => string }
): WirePreparation {
  const isDelete = candidate.kind === 'delete'
  const fields: Record<string, unknown> = {}
  for (const key of isDelete ? DELETE_FIELDS : UPSERT_FIELDS) {
    if (candidate.fields[key] !== undefined) fields[key] = candidate.fields[key]
  }
  let redactionFailed = false
  if (!isDelete && typeof fields.title === 'string') {
    const redacted = safeRedact(options.redactTitle, fields.title, options.hostRef)
    if (redacted === undefined) {
      delete fields.title
      redactionFailed = true
    } else fields.title = redacted
  }
  const wire: WireShape =
    candidate.kind === undefined
      ? { version: candidate.version, sessionKey: candidate.sessionKey, fields }
      : {
          version: candidate.version,
          kind: candidate.kind,
          sessionKey: candidate.sessionKey,
          fields,
        }
  const validate = (shape: WireShape): ValidateCatalogEventResult =>
    shape.kind === undefined ? validateCatalogRow(shape) : validateCatalogEvent(shape)

  // The contract reports a bad `pendingConnect` on a valid event instead of
  // rejecting it. Removing it and validating again keeps what is sent equal to
  // what was validated.
  const validateWithoutBadPendingConnect = (shape: WireShape): ValidateCatalogEventResult => {
    const first = validate(shape)
    if (!first.ok || first.event.pendingConnectDropped === null) return first
    sessionCatalogPendingConnectDroppedTotal.inc({ reason: first.event.pendingConnectDropped })
    delete shape.fields.pendingConnect
    return validate(shape)
  }

  let result = validateWithoutBadPendingConnect(wire)
  let titleDropped = redactionFailed
  if (!result.ok && wire.fields.title !== undefined) {
    delete wire.fields.title
    result = validateWithoutBadPendingConnect(wire)
    titleDropped = result.ok
  }
  if (!result.ok) return { ok: false, code: `invalid_event:${result.reason}` }
  const binding = checkEventBinding(result.event, options.hostRef)
  if (!binding.ok) return { ok: false, code: binding.code }
  return { ok: true, wire, titleDropped }
}

/**
 * A redactor that throws must not leak the raw title: drop it instead, and say
 * so, or the session just looks untitled. Only the error name is logged: the
 * message may quote the title it failed on.
 */
function safeRedact(
  redactTitle: (title: string) => string,
  title: string,
  hostRef: string
): string | undefined {
  try {
    return redactTitle(title)
  } catch (err) {
    logger.warn(
      {
        hostRef,
        code: 'catalog_title_redaction_failed',
        errorName: err instanceof Error ? err.name : typeof err,
      },
      '[SessionCatalog] title redaction failed; the title travels absent'
    )
    return undefined
  }
}
