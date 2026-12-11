/**
 * The single rule for what of a stored catalog projection may leave the host,
 * shared by the live publisher (outbox events) and the rebuilder (snapshot
 * rows): the shared contract's serializer shapes it, the title is redacted
 * first, and the result is validated with the shared contract and bound to
 * this host. A title that does not survive redaction or validation travels
 * absent, so the session is kept. A `pendingConnect` the contract drops
 * travels absent too, and is removed before the title is ever considered: an
 * optional hint must not cost the title. Anything else invalid does not leave
 * the host.
 */
import {
  type CatalogEventKind,
  type CatalogSessionInput,
  type ValidateCatalogEventResult,
  checkEventBinding,
  serializeCatalogEvent,
  serializeCatalogRow,
  validateCatalogEvent,
  validateCatalogRow,
} from '@clerum/session-catalog-contract'
import { logger } from '../logger'
import { sessionCatalogPendingConnectDroppedTotal } from './metrics'
import type { UnvalidatedCatalogRow } from './outboxEvent'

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

/**
 * The stored projection read back as the serializer's input. Typed against
 * the contract's input so a field added there stops this compiling until it
 * is mapped. The values are unchecked on purpose: the serializer is a pure
 * projection and validation runs on its output.
 */
function sessionInputOf(fields: Record<string, unknown>, title: unknown): CatalogSessionInput {
  const input: Record<keyof CatalogSessionInput, unknown> = {
    userId: fields.userId,
    hostRef: fields.hostRef,
    chatId: fields.chatId,
    title,
    startedAtMs: fields.startedAt,
    lastActivityAtMs: fields.lastActivityAt,
    turnCount: fields.turnCount,
    messageCount: fields.messageCount,
    state: fields.state,
    activeTaskId: fields.activeTaskId,
    pendingApproval: fields.pendingApproval,
    pendingConnect: fields.pendingConnect,
  }
  return input as CatalogSessionInput
}

export function prepareCatalogWire(
  candidate: WireCandidate,
  options: { hostRef: string; redactTitle: (title: string) => string }
): WirePreparation {
  const { kind } = candidate
  // The serializer throws on an unknown kind; the row goes to quarantine instead.
  if (kind !== undefined && kind !== 'upsert' && kind !== 'delete') {
    return { ok: false, code: 'invalid_event:invalid_kind' }
  }
  let title = kind === 'delete' ? undefined : candidate.fields.title
  let redactionFailed = false
  if (typeof title === 'string') {
    title = safeRedact(options.redactTitle, title, options.hostRef)
    redactionFailed = title === undefined
  }
  const session = sessionInputOf(candidate.fields, title)
  const serialized =
    kind === undefined
      ? serializeCatalogRow(session, candidate.version)
      : serializeCatalogEvent({ kind, version: candidate.version, session })
  // The serializer derives the key from the fields; the host's stored key is
  // what is sent, so checkEventBinding still catches fields that disagree with it.
  const wire: WireShape = {
    ...serialized,
    sessionKey: candidate.sessionKey,
    fields: { ...serialized.fields },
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
