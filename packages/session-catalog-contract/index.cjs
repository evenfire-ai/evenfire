'use strict'

// Loaded by Node services and by browser bundles: no Buffer and no node:crypto at module
// scope. node:crypto is required lazily, only by the server-side cursor codec.

const MAX_INGEST_BODY_BYTES = 262144
const MAX_INGEST_EVENTS = 100
const MAX_REBUILD_ROWS = 500
const MAX_HIDE_ITEMS = 500
const MAX_CURSOR_LENGTH = 2048
// Lower bound is the minimum Postgres timestamptz (4714-11-24 00:00:00+00 BC), not the JS Date
// minimum: Postgres rejects anything earlier, so accepting it would turn a row into a 5xx.
const MIN_MS = -210866803200000
const MAX_MS = 8640000000000000
const MAX_TITLE_BYTES = 512
const MAX_CHAT_ID = 256
const MAX_STATE = 64
const MAX_ACTIVE_TASK_ID = 256
const MAX_SESSION_KEY = 1024
const MAX_HOST_REF = 253
const MAX_MCP_SERVER_NAME = 253
const MAX_REQUEST_ID = 256
const MAX_INT32 = 2147483647
const MAX_ATTEMPTS = 3
const SESSION_CATALOG_DEFAULT_LIMIT = 50
const SESSION_CATALOG_MAX_LIMIT = 100

const HOST_EPOCH_PATTERN = /^([A-Za-z0-9_-]{16,64})\.([1-9][0-9]{0,14})$/
const HOST_REF_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
const NONCE_PATTERN = /^[a-z0-9-]{8,64}$/
const SESSION_KEY_PATTERN =
  /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}):rpc:([^:]*):([\s\S]*)$/
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const REASON_CODE_PATTERN = /^[a-z0-9_]{1,64}$/
const CONTROL_CHAR_PATTERN = /\p{Cc}/u
// Bidi overrides, zero-width and isolate characters render invisibly: in a
// name a person reads before approving, they can make one value look like another.
const FORMAT_CHAR_PATTERN = /\p{Cf}/u
const LONE_SURROGATE_PATTERN = /\p{Cs}/u

const REBUILD_REQUEST_ANNOTATION = 'clerum.io/session-catalog-rebuild'
const REBUILD_RESULT_ANNOTATION = 'clerum.io/session-catalog-rebuild-result'
const REBUILD_STATUSES = Object.freeze(['pending', 'running', 'completed', 'failed', 'superseded'])
const REBUILD_TERMINAL_STATUSES = Object.freeze(['completed', 'failed', 'superseded'])
// Why one hide item was not hidden: it is malformed, or the user already has
// as many hidden sessions as the server keeps (the per-user cap of C8).
const HIDE_REJECTION_CODES = Object.freeze(['invalid_item', 'hidden_limit'])
const REBUILD_ERRORS = Object.freeze([
  'timeout',
  'incomplete_pages',
  'superseded',
  'unknown_host',
  'attempts_exhausted',
  'invalid_page',
])

// ─── primitives ────────────────────────────────────────────────────────────

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function isWellFormed(s) {
  return typeof s.isWellFormed === 'function' ? s.isWellFormed() : !LONE_SURROGATE_PATTERN.test(s)
}

/** A string Postgres TEXT accepts and logs/JSON cannot be confused by. */
function isCleanString(value) {
  return typeof value === 'string' && isWellFormed(value) && !CONTROL_CHAR_PATTERN.test(value)
}

// Postgres char_length counts code points, not UTF-16 units.
function codePointLength(s) {
  let n = 0
  for (const _ of s) n += 1
  return n
}

function utf8ByteLength(s) {
  return new TextEncoder().encode(s).length
}

function isIntInRange(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

function isValidMs(value) {
  return isIntInRange(value, MIN_MS, MAX_MS)
}

function isValidHostRef(value) {
  return typeof value === 'string' && value.length <= MAX_HOST_REF && HOST_REF_PATTERN.test(value)
}

function isValidChatId(value) {
  return isBoundedCleanString(value, MAX_CHAT_ID)
}

function isValidTitle(value) {
  if (!isCleanString(value) || value.length === 0) return false
  return utf8ByteLength(value) <= MAX_TITLE_BYTES
}

function isValidNonce(value) {
  return typeof value === 'string' && NONCE_PATTERN.test(value)
}

// Bounded by length rather than an enum: a new mcp-host FSM state must not
// poison the ingest of a control-api deployed before it.
function isValidState(value) {
  return value === null || isBoundedCleanString(value, MAX_STATE)
}

function isValidActiveTaskId(value) {
  return isBoundedCleanString(value, MAX_ACTIVE_TASK_ID)
}

function isBoundedCleanString(value, maxCodePoints) {
  if (!isCleanString(value) || value.length === 0) return false
  return codePointLength(value) <= maxCodePoints
}

function isValidIsoTimestamp(value) {
  if (typeof value !== 'string') return false
  const ms = Date.parse(value)
  if (!isValidMs(ms)) return false
  return new Date(ms).toISOString() === value
}

function msFrom(value) {
  if (value instanceof Date) return value.getTime()
  return value
}

function fail(reason) {
  return { ok: false, reason }
}

function invariant(condition, message) {
  if (!condition) throw new TypeError(`session-catalog-contract: ${message}`)
}

// ─── identity ──────────────────────────────────────────────────────────────

function parseHostEpoch(value) {
  if (typeof value !== 'string') return fail('invalid_host_epoch')
  const match = HOST_EPOCH_PATTERN.exec(value)
  if (!match) return fail('invalid_host_epoch')
  return { ok: true, hostEpoch: value, dbId: match[1], epochSeq: match[2], epochSeqNumber: Number(match[2]) }
}

function buildSessionKey(userId, hostRef, chatId) {
  return `${userId}:rpc:${hostRef}:${chatId}`
}

// Parsed from the left: the UUID and the hostRef never contain ':', the chatId may.
function parseSessionKey(sessionKey) {
  if (!isCleanString(sessionKey)) return fail('invalid_session_key')
  if (codePointLength(sessionKey) > MAX_SESSION_KEY) return fail('session_key_too_long')
  const match = SESSION_KEY_PATTERN.exec(sessionKey)
  if (!match) return fail('invalid_session_key')
  const [, userId, hostRef, chatId] = match
  if (!isValidHostRef(hostRef)) return fail('invalid_host_ref')
  if (!isValidChatId(chatId)) return fail('invalid_chat_id')
  return { ok: true, userId: userId.toLowerCase(), hostRef, chatId }
}

// ─── ingest events ─────────────────────────────────────────────────────────

function readDeclared(fields) {
  const declared = {}
  for (const key of ['hostRef', 'userId', 'chatId']) {
    if (!hasOwn(fields, key) || fields[key] === undefined) continue
    if (!isCleanString(fields[key])) return { error: `invalid_declared_${key.toLowerCase()}` }
    declared[key] = fields[key]
  }
  return { declared }
}

function readOptionalNullableString(fields, key, isValid) {
  if (!hasOwn(fields, key) || fields[key] === undefined) return { value: null }
  if (fields[key] !== null && !isValid(fields[key])) return { error: `invalid_${snake(key)}` }
  return { value: fields[key] }
}

// The only field that is normalized instead of rejected: an optional hint
// must never send a whole session to quarantine or fail a rebuild page, for
// example when mcp-host runs a newer contract than this control-api. A value
// that does not pass is treated as absent and reported through `dropped`.
// Keys other than the two read here are ignored.
function readPendingConnect(fields, pendingApproval) {
  try {
    if (!hasOwn(fields, 'pendingConnect')) return { value: null, dropped: null }
    const raw = fields.pendingConnect
    if (raw === undefined || raw === null) return { value: null, dropped: null }
    const value = parsePendingConnect(raw)
    if (!value.ok) return { value: null, dropped: value.reason }
    // A pending connect only means something while an approval is pending; the
    // DDL holds the same rule, so the pair is never written without it.
    if (pendingApproval !== true) return { value: null, dropped: 'pending_connect_without_approval' }
    return { value: value.pendingConnect, dropped: null }
  } catch {
    return { value: null, dropped: 'pending_connect_exception' }
  }
}

function isPendingConnectString(value, maxCodePoints) {
  return isBoundedCleanString(value, maxCodePoints) && !FORMAT_CHAR_PATTERN.test(value)
}

function parsePendingConnect(raw) {
  if (!isPlainObject(raw)) return fail('pending_connect_not_object')
  // Read once: what is validated is exactly what is returned.
  const mcpServerName = raw.mcpServerName
  const requestId = raw.requestId
  if (!isPendingConnectString(mcpServerName, MAX_MCP_SERVER_NAME)) return fail('invalid_pending_connect_server')
  if (!isPendingConnectString(requestId, MAX_REQUEST_ID)) return fail('invalid_pending_connect_request_id')
  return { ok: true, pendingConnect: { mcpServerName, requestId } }
}

function snake(key) {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
}

function validateEventBody(raw, kind) {
  if (!isPlainObject(raw)) return fail('event_not_object')
  if (!Number.isSafeInteger(raw.version) || raw.version < 1) return fail('invalid_version')
  const key = parseSessionKey(raw.sessionKey)
  if (!key.ok) return key
  if (!isPlainObject(raw.fields)) return fail('invalid_fields')
  const fields = raw.fields

  const declaredResult = readDeclared(fields)
  if (declaredResult.error) return fail(declaredResult.error)

  if (!isValidMs(fields.startedAt)) return fail('invalid_started_at')
  if (!isValidMs(fields.lastActivityAt)) return fail('invalid_last_activity_at')

  const event = {
    version: raw.version,
    kind,
    sessionKey: raw.sessionKey,
    userId: key.userId,
    hostRef: key.hostRef,
    chatId: key.chatId,
    title: null,
    startedAtMs: fields.startedAt,
    lastActivityAtMs: fields.lastActivityAt,
    turnCount: 0,
    messageCount: 0,
    state: null,
    activeTaskId: null,
    pendingApproval: false,
    pendingConnect: null,
    pendingConnectDropped: null,
    declared: declaredResult.declared,
  }
  // A delete only needs what the minimal tombstone row requires; anything else is ignored.
  if (kind === 'delete') return { ok: true, event }

  if (hasOwn(fields, 'title') && fields.title !== undefined) {
    // '' would encrypt to the 16-byte GCM tag alone and violate the ciphertext length CHECK.
    if (!isValidTitle(fields.title)) return fail('invalid_title')
    event.title = fields.title
  }
  if (!isIntInRange(fields.turnCount, 0, MAX_INT32)) return fail('invalid_turn_count')
  if (!isIntInRange(fields.messageCount, 0, MAX_INT32)) return fail('invalid_message_count')
  if (typeof fields.pendingApproval !== 'boolean') return fail('invalid_pending_approval')
  const state = readOptionalNullableString(fields, 'state', isValidState)
  if (state.error) return fail(state.error)
  const activeTaskId = readOptionalNullableString(fields, 'activeTaskId', isValidActiveTaskId)
  if (activeTaskId.error) return fail(activeTaskId.error)

  event.turnCount = fields.turnCount
  event.messageCount = fields.messageCount
  event.pendingApproval = fields.pendingApproval
  event.state = state.value
  event.activeTaskId = activeTaskId.value
  const pendingConnect = readPendingConnect(fields, fields.pendingApproval)
  event.pendingConnect = pendingConnect.value
  event.pendingConnectDropped = pendingConnect.dropped
  return { ok: true, event }
}

// Never throws: an exception on hostile input (getters, proxies, odd types) must count as an
// invalid event with its index, not as a 5xx that the publisher would retry forever.
function validateCatalogEvent(raw) {
  try {
    if (!isPlainObject(raw)) return fail('event_not_object')
    if (raw.kind !== 'upsert' && raw.kind !== 'delete') return fail('invalid_kind')
    return validateEventBody(raw, raw.kind)
  } catch {
    return fail('validation_exception')
  }
}

function validateCatalogRow(raw) {
  try {
    return validateEventBody(raw, 'upsert')
  } catch {
    return fail('validation_exception')
  }
}

function checkEventBinding(parsed, hostRef) {
  if (parsed.hostRef !== hostRef) return { ok: false, code: 'host_binding_mismatch' }
  const declared = parsed.declared || {}
  if (declared.hostRef !== undefined && declared.hostRef !== parsed.hostRef) {
    return { ok: false, code: 'fields_mismatch' }
  }
  // UUID identity is case-insensitive; the parsed userId is already lower-cased.
  if (declared.userId !== undefined && declared.userId.toLowerCase() !== parsed.userId) {
    return { ok: false, code: 'fields_mismatch' }
  }
  if (declared.chatId !== undefined && declared.chatId !== parsed.chatId) {
    return { ok: false, code: 'fields_mismatch' }
  }
  return { ok: true }
}

function projectFields(session, kind) {
  invariant(isPlainObject(session), 'session must be an object')
  const fields = {
    hostRef: session.hostRef,
    userId: session.userId,
    chatId: session.chatId,
  }
  if (kind === 'upsert' && session.title !== null && session.title !== undefined) {
    fields.title = session.title
  }
  fields.startedAt = msFrom(session.startedAtMs)
  fields.lastActivityAt = msFrom(session.lastActivityAtMs)
  if (kind === 'upsert') {
    fields.turnCount = session.turnCount
    fields.messageCount = session.messageCount
    fields.state = session.state === undefined ? null : session.state
    fields.activeTaskId = session.activeTaskId === undefined ? null : session.activeTaskId
    fields.pendingApproval = session.pendingApproval
    const pendingConnect = session.pendingConnect
    if (isPlainObject(pendingConnect)) {
      fields.pendingConnect = { mcpServerName: pendingConnect.mcpServerName, requestId: pendingConnect.requestId }
    } else if (pendingConnect !== null && pendingConnect !== undefined) {
      fields.pendingConnect = pendingConnect
    }
  }
  return fields
}

// Pure projection: content is not validated here so the producer can serialize first and then
// decide (validateCatalogEvent / validateCatalogRow) what to quarantine or skip.
function serializeCatalogEvent({ kind, version, session }) {
  invariant(kind === 'upsert' || kind === 'delete', 'kind must be upsert or delete')
  invariant(isPlainObject(session), 'session must be an object')
  return {
    version,
    kind,
    sessionKey: buildSessionKey(session.userId, session.hostRef, session.chatId),
    fields: projectFields(session, kind),
  }
}

function serializeCatalogRow(session, version) {
  invariant(isPlainObject(session), 'session must be an object')
  return {
    version,
    sessionKey: buildSessionKey(session.userId, session.hostRef, session.chatId),
    fields: projectFields(session, 'upsert'),
  }
}

function invalidBatch(reason, eventIndex) {
  const out = { ok: false, error: 'invalid_catalog_batch', reason }
  if (eventIndex !== undefined) out.eventIndex = eventIndex
  return out
}

function parseIngestBatch(raw) {
  if (!isPlainObject(raw)) return invalidBatch('batch_not_object')
  const epoch = parseHostEpoch(raw.hostEpoch)
  if (!epoch.ok) return invalidBatch('invalid_host_epoch')
  if (!Array.isArray(raw.events)) return invalidBatch('events_not_array')
  if (raw.events.length === 0) return invalidBatch('events_empty')
  if (raw.events.length > MAX_INGEST_EVENTS) return invalidBatch('too_many_events')

  // Ordering is an envelope property: checked first so a bad event cannot hide it and send
  // the publisher into a bisection of a batch that is malformed as a whole. A version that
  // fails per-event validation (not a safe integer >= 1) is no ordering datum: it is left to
  // validateCatalogEvent so the error keeps the index of the event that carries it.
  let previous = 0
  for (const candidate of raw.events) {
    const version = isPlainObject(candidate) ? candidate.version : undefined
    if (!Number.isSafeInteger(version) || version < 1) continue
    if (version <= previous) return invalidBatch('versions_not_increasing')
    previous = version
  }
  const events = []
  for (let i = 0; i < raw.events.length; i += 1) {
    const result = validateCatalogEvent(raw.events[i])
    if (!result.ok) return invalidBatch(result.reason, i)
    events.push(result.event)
  }
  return {
    ok: true,
    batch: {
      hostEpoch: epoch.hostEpoch,
      dbId: epoch.dbId,
      epochSeq: epoch.epochSeq,
      epochSeqNumber: epoch.epochSeqNumber,
      events,
    },
  }
}

// ─── ingest responses ──────────────────────────────────────────────────────

// The index points into an ingest batch (up to MAX_INGEST_EVENTS events) or a
// rebuild page (up to MAX_REBUILD_ROWS rows). The bound comes from the context
// so the ingest parser stays as strict as its batch.
const EVENT_INDEX_BOUNDS = [MAX_INGEST_EVENTS, MAX_REBUILD_ROWS]

function indexBound(options) {
  const maxItems = options?.maxItems ?? MAX_INGEST_EVENTS
  invariant(EVENT_INDEX_BOUNDS.includes(maxItems), 'maxItems must be MAX_INGEST_EVENTS or MAX_REBUILD_ROWS')
  return maxItems
}

function isEventIndex(value, maxItems = MAX_INGEST_EVENTS) {
  return isIntInRange(value, 0, maxItems - 1)
}

function isEpochSeqNumber(value) {
  return isIntInRange(value, 1, 999999999999999)
}

function buildIngestResponse({ appliedThroughVersion, lastAppliedVersion }) {
  invariant(isIntInRange(appliedThroughVersion, 1, Number.MAX_SAFE_INTEGER), 'appliedThroughVersion')
  invariant(isIntInRange(lastAppliedVersion, 0, Number.MAX_SAFE_INTEGER), 'lastAppliedVersion')
  return { appliedThroughVersion, lastAppliedVersion }
}

function parseIngestResponse(raw) {
  if (!isPlainObject(raw)) return fail('not_object')
  if (!isIntInRange(raw.appliedThroughVersion, 1, Number.MAX_SAFE_INTEGER)) {
    return fail('invalid_applied_through_version')
  }
  if (!isIntInRange(raw.lastAppliedVersion, 0, Number.MAX_SAFE_INTEGER)) {
    return fail('invalid_last_applied_version')
  }
  return {
    ok: true,
    appliedThroughVersion: raw.appliedThroughVersion,
    lastAppliedVersion: raw.lastAppliedVersion,
  }
}

// `reason` is always one of this module's fixed codes, never user data, so it is safe to echo.
function buildInvalidBatchError({ eventIndex, reason } = {}, options) {
  const maxItems = indexBound(options)
  const out = { error: 'invalid_catalog_batch' }
  if (eventIndex !== undefined) {
    invariant(isEventIndex(eventIndex, maxItems), 'eventIndex')
    out.eventIndex = eventIndex
  }
  if (reason !== undefined) {
    invariant(typeof reason === 'string' && REASON_CODE_PATTERN.test(reason), 'reason')
    out.reason = reason
  }
  return out
}

function parseInvalidBatchError(raw, options) {
  const maxItems = indexBound(options)
  if (!isPlainObject(raw) || raw.error !== 'invalid_catalog_batch') return fail('not_invalid_catalog_batch')
  const out = { ok: true, error: 'invalid_catalog_batch' }
  if (raw.eventIndex !== undefined) {
    if (!isEventIndex(raw.eventIndex, maxItems)) return fail('invalid_event_index')
    out.eventIndex = raw.eventIndex
  }
  if (raw.reason !== undefined) {
    if (typeof raw.reason !== 'string' || !REASON_CODE_PATTERN.test(raw.reason)) return fail('invalid_reason')
    out.reason = raw.reason
  }
  return out
}

function buildBindingMismatchError(eventIndex, options) {
  invariant(isEventIndex(eventIndex, indexBound(options)), 'eventIndex')
  return { error: 'host_binding_mismatch', eventIndex }
}

function parseBindingMismatchError(raw, options) {
  const maxItems = indexBound(options)
  if (!isPlainObject(raw) || raw.error !== 'host_binding_mismatch') return fail('not_host_binding_mismatch')
  if (!isEventIndex(raw.eventIndex, maxItems)) return fail('invalid_event_index')
  return { ok: true, error: 'host_binding_mismatch', eventIndex: raw.eventIndex }
}

function buildStaleEpochError(currentEpochSeq) {
  invariant(isEpochSeqNumber(currentEpochSeq), 'currentEpochSeq')
  return { error: 'stale_epoch', currentEpochSeq }
}

function parseStaleEpochError(raw) {
  if (!isPlainObject(raw) || raw.error !== 'stale_epoch') return fail('not_stale_epoch')
  if (!isEpochSeqNumber(raw.currentEpochSeq)) return fail('invalid_current_epoch_seq')
  return { ok: true, error: 'stale_epoch', currentEpochSeq: raw.currentEpochSeq }
}

// ─── rebuild phases ────────────────────────────────────────────────────────

function isAttempt(value) {
  return isIntInRange(value, 1, MAX_ATTEMPTS)
}

// pages_received is INTEGER[] and row_count INTEGER: page numbers must fit in int4.
function isPageNumber(value) {
  return isIntInRange(value, 0, MAX_INT32)
}

function parsePhaseEnvelope(raw) {
  if (!isPlainObject(raw)) return fail('phase_not_object')
  if (!isValidNonce(raw.nonce)) return fail('invalid_nonce')
  switch (raw.phase) {
    case 'start': {
      const epoch = parseHostEpoch(raw.hostEpoch)
      if (!epoch.ok) return fail('invalid_host_epoch')
      if (!isIntInRange(raw.snapshotVersion, 0, Number.MAX_SAFE_INTEGER)) {
        return fail('invalid_snapshot_version')
      }
      return {
        ok: true,
        phase: {
          phase: 'start',
          nonce: raw.nonce,
          hostEpoch: epoch.hostEpoch,
          dbId: epoch.dbId,
          epochSeq: epoch.epochSeq,
          epochSeqNumber: epoch.epochSeqNumber,
          snapshotVersion: raw.snapshotVersion,
        },
      }
    }
    case 'rows': {
      if (!isAttempt(raw.attempt)) return fail('invalid_attempt')
      if (!isPageNumber(raw.pageSeq)) return fail('invalid_page_seq')
      if (!Array.isArray(raw.rows)) return fail('rows_not_array')
      if (raw.rows.length > MAX_REBUILD_ROWS) return fail('too_many_rows')
      return { ok: true, phase: { phase: 'rows', nonce: raw.nonce, attempt: raw.attempt, pageSeq: raw.pageSeq } }
    }
    case 'end': {
      if (!isAttempt(raw.attempt)) return fail('invalid_attempt')
      if (!isPageNumber(raw.pageCount)) return fail('invalid_page_count')
      return {
        ok: true,
        phase: { phase: 'end', nonce: raw.nonce, attempt: raw.attempt, pageCount: raw.pageCount },
      }
    }
    default:
      return fail('invalid_phase')
  }
}

// An invalid row does not fail the envelope: the route still needs nonce/attempt to move the
// rebuild to failed/invalid_page. `rows` is emptied so no partial page can be written by mistake.
function parseRebuildPhase(raw) {
  try {
    const envelope = parsePhaseEnvelope(raw)
    if (!envelope.ok || envelope.phase.phase !== 'rows') return envelope
    const rows = []
    for (let i = 0; i < raw.rows.length; i += 1) {
      const result = validateCatalogRow(raw.rows[i])
      if (!result.ok) {
        return { ok: true, phase: { ...envelope.phase, rows: [], rowError: { rowIndex: i, reason: result.reason } } }
      }
      rows.push(result.event)
    }
    return { ok: true, phase: { ...envelope.phase, rows, rowError: null } }
  } catch {
    return fail('validation_exception')
  }
}

function serializeRebuildPhase(phase) {
  const parsed = parseRebuildPhase(phase)
  invariant(parsed.ok, `invalid rebuild phase (${parsed.reason})`)
  const p = phase
  switch (p.phase) {
    case 'start':
      return { phase: 'start', nonce: p.nonce, hostEpoch: p.hostEpoch, snapshotVersion: p.snapshotVersion }
    case 'rows':
      invariant(parsed.phase.rowError === null, `invalid row at index ${parsed.phase.rowError?.rowIndex}`)
      return {
        phase: 'rows',
        nonce: p.nonce,
        attempt: p.attempt,
        pageSeq: p.pageSeq,
        rows: p.rows.map((row) => ({ version: row.version, sessionKey: row.sessionKey, fields: row.fields })),
      }
    default:
      return { phase: 'end', nonce: p.nonce, attempt: p.attempt, pageCount: p.pageCount }
  }
}

// ─── rebuild responses ─────────────────────────────────────────────────────

function isRebuildStatus(value) {
  return REBUILD_STATUSES.includes(value)
}

function isTerminalStatus(value) {
  return REBUILD_TERMINAL_STATUSES.includes(value)
}

function isNullableRebuildError(value) {
  return value === null || REBUILD_ERRORS.includes(value)
}

function isNullableRowCount(value) {
  return value === null || isIntInRange(value, 0, MAX_INT32)
}

function isNullableHostEpoch(value) {
  return value === null || parseHostEpoch(value).ok
}

function checkRebuildPoll(v) {
  if (!isPlainObject(v)) return 'not_object'
  if (!isValidNonce(v.nonce)) return 'invalid_nonce'
  // attempt is 0 while the rebuild is still pending (no start yet).
  if (!isIntInRange(v.attempt, 0, MAX_ATTEMPTS)) return 'invalid_attempt'
  if (!isNullableHostEpoch(v.currentEpoch)) return 'invalid_current_epoch'
  return null
}

function buildRebuildPoll({ nonce, attempt, currentEpoch }) {
  const out = { nonce, attempt, currentEpoch }
  const problem = checkRebuildPoll(out)
  invariant(problem === null, `rebuild poll: ${problem}`)
  return out
}

function parseRebuildPoll(raw) {
  const problem = checkRebuildPoll(raw)
  if (problem) return fail(problem)
  return { ok: true, nonce: raw.nonce, attempt: raw.attempt, currentEpoch: raw.currentEpoch }
}

function buildRebuildStartResponse({ attempt }) {
  invariant(isAttempt(attempt), 'attempt')
  return { attempt }
}

function parseRebuildStartResponse(raw) {
  if (!isPlainObject(raw) || !isAttempt(raw.attempt)) return fail('invalid_attempt')
  return { ok: true, attempt: raw.attempt }
}

function checkRebuildEnd(v) {
  if (!isPlainObject(v)) return 'not_object'
  if (!isTerminalStatus(v.status)) return 'invalid_status'
  if (!isNullableRowCount(v.rowCount)) return 'invalid_row_count'
  if (!isNullableRebuildError(v.error)) return 'invalid_error'
  return null
}

function buildRebuildEndResponse({ status, rowCount, error }) {
  const out = { status, rowCount, error }
  const problem = checkRebuildEnd(out)
  invariant(problem === null, `rebuild end response: ${problem}`)
  return out
}

function parseRebuildEndResponse(raw) {
  const problem = checkRebuildEnd(raw)
  if (problem) return fail(problem)
  return { ok: true, status: raw.status, rowCount: raw.rowCount, error: raw.error }
}

function buildRebuildNotActiveError({ status, rebuildError }) {
  invariant(isRebuildStatus(status), 'status')
  invariant(isNullableRebuildError(rebuildError), 'rebuildError')
  return { error: 'rebuild_not_active', status, rebuildError }
}

function parseRebuildNotActiveError(raw) {
  if (!isPlainObject(raw) || raw.error !== 'rebuild_not_active') return fail('not_rebuild_not_active')
  if (!isRebuildStatus(raw.status)) return fail('invalid_status')
  if (!isNullableRebuildError(raw.rebuildError)) return fail('invalid_rebuild_error')
  return { ok: true, error: 'rebuild_not_active', status: raw.status, rebuildError: raw.rebuildError }
}

function buildUnknownNonceError() {
  return { error: 'unknown_nonce' }
}

function parseUnknownNonceError(raw) {
  if (!isPlainObject(raw) || raw.error !== 'unknown_nonce') return fail('not_unknown_nonce')
  return { ok: true, error: 'unknown_nonce' }
}

function checkRegister(v) {
  if (!isPlainObject(v)) return 'not_object'
  if (!isRebuildStatus(v.status)) return 'invalid_status'
  if (!isPlainObject(v.latest)) return 'invalid_latest'
  if (!isValidNonce(v.latest.nonce)) return 'invalid_latest_nonce'
  if (!isRebuildStatus(v.latest.status)) return 'invalid_latest_status'
  return null
}

function buildRebuildRegisterResponse({ status, latest }) {
  invariant(isPlainObject(latest), 'latest')
  const out = { status, latest: { nonce: latest.nonce, status: latest.status } }
  const problem = checkRegister(out)
  invariant(problem === null, `rebuild register response: ${problem}`)
  return out
}

function parseRebuildRegisterResponse(raw) {
  const problem = checkRegister(raw)
  if (problem) return fail(problem)
  return { ok: true, status: raw.status, latest: { nonce: raw.latest.nonce, status: raw.latest.status } }
}

function checkStatusResponse(v) {
  if (!isPlainObject(v)) return 'not_object'
  if (!isValidNonce(v.nonce)) return 'invalid_nonce'
  if (!isRebuildStatus(v.status)) return 'invalid_status'
  if (!isIntInRange(v.attempt, 0, MAX_ATTEMPTS)) return 'invalid_attempt'
  if (!isNullableRowCount(v.rowCount)) return 'invalid_row_count'
  if (!isNullableRebuildError(v.error)) return 'invalid_error'
  if (v.completedAt !== null && !isValidIsoTimestamp(v.completedAt)) return 'invalid_completed_at'
  if (typeof v.needsRebuild !== 'boolean') return 'invalid_needs_rebuild'
  return null
}

function buildRebuildStatusResponse({ nonce, status, attempt, rowCount, error, completedAt, needsRebuild }) {
  const out = { nonce, status, attempt, rowCount, error, completedAt, needsRebuild }
  const problem = checkStatusResponse(out)
  invariant(problem === null, `rebuild status response: ${problem}`)
  return out
}

function parseRebuildStatusResponse(raw) {
  const problem = checkStatusResponse(raw)
  if (problem) return fail(problem)
  return {
    ok: true,
    nonce: raw.nonce,
    status: raw.status,
    attempt: raw.attempt,
    rowCount: raw.rowCount,
    error: raw.error,
    completedAt: raw.completedAt,
    needsRebuild: raw.needsRebuild,
  }
}

function formatRebuildResultAnnotation({ nonce, status, rowCount, error }) {
  invariant(isValidNonce(nonce), 'nonce')
  invariant(isTerminalStatus(status), 'only terminal statuses are written to the result annotation')
  invariant(rowCount === null || rowCount === undefined || isIntInRange(rowCount, 0, MAX_INT32), 'rowCount')
  invariant(error === null || error === undefined || REBUILD_ERRORS.includes(error), 'error')
  return `${nonce}:${status}:${rowCount ?? 0}:${error ?? '-'}`
}

function parseRebuildResultAnnotation(value) {
  if (typeof value !== 'string') return fail('not_string')
  const parts = value.split(':')
  if (parts.length !== 4) return fail('invalid_shape')
  const [nonce, status, rowCountText, errorText] = parts
  if (!isValidNonce(nonce)) return fail('invalid_nonce')
  if (!isTerminalStatus(status)) return fail('invalid_status')
  if (!/^(0|[1-9][0-9]{0,9})$/.test(rowCountText)) return fail('invalid_row_count')
  const rowCount = Number(rowCountText)
  if (rowCount > MAX_INT32) return fail('invalid_row_count')
  if (errorText !== '-' && !REBUILD_ERRORS.includes(errorText)) return fail('invalid_error')
  return { ok: true, nonce, status, rowCount, error: errorText === '-' ? null : errorText }
}

// ─── read: items and cursor ────────────────────────────────────────────────

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

function base64UrlEncode(bytes) {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out +=
      BASE64URL_ALPHABET[(n >> 18) & 63] +
      BASE64URL_ALPHABET[(n >> 12) & 63] +
      BASE64URL_ALPHABET[(n >> 6) & 63] +
      BASE64URL_ALPHABET[n & 63]
  }
  const rest = bytes.length - i
  if (rest === 1) {
    const n = bytes[i] << 16
    out += BASE64URL_ALPHABET[(n >> 18) & 63] + BASE64URL_ALPHABET[(n >> 12) & 63]
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out +=
      BASE64URL_ALPHABET[(n >> 18) & 63] + BASE64URL_ALPHABET[(n >> 12) & 63] + BASE64URL_ALPHABET[(n >> 6) & 63]
  }
  return out
}

function base64UrlDecode(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null
  const bytes = []
  let buffer = 0
  let bits = 0
  for (const ch of text) {
    buffer = (buffer << 6) | BASE64URL_ALPHABET.indexOf(ch)
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((buffer >> bits) & 0xff)
    }
    buffer &= (1 << bits) - 1
  }
  const out = Uint8Array.from(bytes)
  // Reject non-canonical spellings (non-zero padding bits) so each cursor has one encoding.
  if (base64UrlEncode(out) !== text) return null
  return out
}

function cursorQueryHash({ userId, teamId, agent }) {
  const { createHash } = require('node:crypto')
  return createHash('sha256')
    .update(JSON.stringify([userId.toLowerCase(), teamId ? teamId.toLowerCase() : null, agent ?? null]))
    .digest('hex')
    .slice(0, 24)
}

function checkCursorQuery(query) {
  invariant(isPlainObject(query), 'query must be an object')
  invariant(typeof query.userId === 'string' && UUID_PATTERN.test(query.userId), 'query.userId')
  invariant(
    query.teamId === null || query.teamId === undefined || (typeof query.teamId === 'string' && UUID_PATTERN.test(query.teamId)),
    'query.teamId',
  )
  invariant(query.agent === null || query.agent === undefined || isValidHostRef(query.agent), 'query.agent')
}

function encodeSessionCatalogCursor({ t, h, c }, query) {
  checkCursorQuery(query)
  invariant(isValidMs(t), 'cursor t')
  invariant(isValidHostRef(h), 'cursor h')
  invariant(isValidChatId(c), 'cursor c')
  const json = JSON.stringify({ v: 1, q: cursorQueryHash(query), t, h, c })
  const encoded = base64UrlEncode(new TextEncoder().encode(json))
  invariant(encoded.length <= MAX_CURSOR_LENGTH, 'cursor too long')
  return encoded
}

const CURSOR_KEYS = ['c', 'h', 'q', 't', 'v']

function decodeSessionCatalogCursor(raw, query) {
  // A malformed query is a server bug, not a bad client cursor: it must surface, not become a 400.
  checkCursorQuery(query)
  const invalid = { ok: false, error: 'invalid_cursor' }
  try {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) return invalid
    const bytes = base64UrlDecode(raw)
    if (!bytes) return invalid
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!isPlainObject(payload)) return invalid
    if (Object.keys(payload).sort().join(',') !== CURSOR_KEYS.join(',')) return invalid
    if (payload.v !== 1) return invalid
    if (payload.q !== cursorQueryHash(query)) return invalid
    if (!isValidMs(payload.t)) return invalid
    if (!isValidHostRef(payload.h)) return invalid
    if (!isValidChatId(payload.c)) return invalid
    return { ok: true, t: payload.t, h: payload.h, c: payload.c }
  } catch {
    // Any malformed cursor (bad JSON, bad UTF-8) is the client's 400, never a server error.
    return invalid
  }
}

// Omitted, never thrown, when invalid: the DDL bounds the pair's lengths but
// not control or format characters, so a writer that bypasses the validator (a manual
// SQL fix) must cost the hint, not the whole page or the item on the client.
function readItemPendingConnect(raw, pendingApproval) {
  if (raw === null || raw === undefined || pendingApproval !== true) return null
  const parsed = parsePendingConnect(raw)
  return parsed.ok ? parsed.pendingConnect : null
}

function buildItem(row) {
  invariant(isPlainObject(row), 'row must be an object')
  const lastActivityAtMs = msFrom(row.lastActivityAt)
  invariant(isValidHostRef(row.hostRef), 'row.hostRef')
  invariant(isValidChatId(row.chatId), 'row.chatId')
  invariant(row.title === null || row.title === undefined || isValidTitle(row.title), 'row.title')
  invariant(isValidMs(lastActivityAtMs), 'row.lastActivityAt')
  invariant(isIntInRange(row.turnCount, 0, MAX_INT32), 'row.turnCount')
  invariant(isIntInRange(row.messageCount, 0, MAX_INT32), 'row.messageCount')
  invariant(row.state === undefined || isValidState(row.state), 'row.state')
  invariant(row.activeTaskId === null || row.activeTaskId === undefined || isValidActiveTaskId(row.activeTaskId), 'row.activeTaskId')
  invariant(typeof row.pendingApproval === 'boolean', 'row.pendingApproval')

  const item = { agent: row.hostRef, chatId: row.chatId }
  if (row.title !== null && row.title !== undefined) item.title = row.title
  item.lastActivityAt = new Date(lastActivityAtMs).toISOString()
  item.turnCount = row.turnCount
  item.messageCount = row.messageCount
  item.state = row.state === undefined ? null : row.state
  if (row.activeTaskId !== null && row.activeTaskId !== undefined) item.activeTaskId = row.activeTaskId
  item.pendingApproval = row.pendingApproval
  const pendingConnect = readItemPendingConnect(row.pendingConnect, row.pendingApproval)
  if (pendingConnect) item.pendingConnect = pendingConnect
  return { item, lastActivityAtMs }
}

// `rows` must be fetched with LIMIT limit + 1: the extra row only signals that a next page exists.
function buildSessionCatalogPage(rows, { userId, teamId, agent, limit }) {
  invariant(Array.isArray(rows), 'rows must be an array')
  invariant(isIntInRange(limit, 1, SESSION_CATALOG_MAX_LIMIT), 'limit')
  const query = { userId, teamId: teamId ?? null, agent: agent ?? null }
  checkCursorQuery(query)

  const included = rows.slice(0, limit).map(buildItem)
  const page = { items: included.map((entry) => entry.item) }
  if (rows.length > limit) {
    const last = included[included.length - 1]
    page.nextCursor = encodeSessionCatalogCursor(
      { t: last.lastActivityAtMs, h: last.item.agent, c: last.item.chatId },
      query,
    )
  }
  return page
}

function parseItem(raw) {
  if (!isPlainObject(raw)) return null
  if (!isValidHostRef(raw.agent) || !isValidChatId(raw.chatId)) return null
  if (raw.title !== undefined && !isValidTitle(raw.title)) return null
  if (!isValidIsoTimestamp(raw.lastActivityAt)) return null
  if (!isIntInRange(raw.turnCount, 0, MAX_INT32)) return null
  if (!isIntInRange(raw.messageCount, 0, MAX_INT32)) return null
  if (!isValidState(raw.state)) return null
  if (raw.activeTaskId !== undefined && !isValidActiveTaskId(raw.activeTaskId)) return null
  if (typeof raw.pendingApproval !== 'boolean') return null

  const item = { agent: raw.agent, chatId: raw.chatId }
  if (raw.title !== undefined) item.title = raw.title
  item.lastActivityAt = raw.lastActivityAt
  item.turnCount = raw.turnCount
  item.messageCount = raw.messageCount
  item.state = raw.state
  if (raw.activeTaskId !== undefined) item.activeTaskId = raw.activeTaskId
  item.pendingApproval = raw.pendingApproval
  const pendingConnect = readItemPendingConnect(raw.pendingConnect, raw.pendingApproval)
  if (pendingConnect) item.pendingConnect = pendingConnect
  return item
}

function parseSessionCatalogPage(raw) {
  try {
    if (!isPlainObject(raw)) return fail('not_object')
    if (!Array.isArray(raw.items)) return fail('items_not_array')
    if (raw.nextCursor !== undefined) {
      if (typeof raw.nextCursor !== 'string' || raw.nextCursor.length === 0) return fail('invalid_next_cursor')
      if (raw.nextCursor.length > MAX_CURSOR_LENGTH) return fail('invalid_next_cursor')
    }
    const items = []
    let dropped = 0
    for (const candidate of raw.items) {
      const item = parseItem(candidate)
      if (item) items.push(item)
      else dropped += 1
    }
    const out = { ok: true, items, dropped }
    if (raw.nextCursor !== undefined) out.nextCursor = raw.nextCursor
    return out
  } catch {
    return fail('validation_exception')
  }
}

// ─── hide ──────────────────────────────────────────────────────────────────

function isValidHiddenItem(item) {
  return isPlainObject(item) && isValidHostRef(item.agent) && isValidChatId(item.chatId)
}

function parseHideBatchRequest(raw) {
  if (!isPlainObject(raw) || !Array.isArray(raw.items)) return fail('items_not_array')
  if (raw.items.length > MAX_HIDE_ITEMS) return fail('too_many_items')
  return { ok: true, items: raw.items }
}

function checkHideResponse(v) {
  if (!isPlainObject(v)) return 'not_object'
  if (!isIntInRange(v.hidden, 0, MAX_HIDE_ITEMS)) return 'invalid_hidden'
  if (!Array.isArray(v.rejected) || v.rejected.length > MAX_HIDE_ITEMS) return 'invalid_rejected'
  for (const entry of v.rejected) {
    if (!isPlainObject(entry)) return 'invalid_rejected'
    if (!isIntInRange(entry.index, 0, MAX_HIDE_ITEMS - 1)) return 'invalid_rejected'
    if (!HIDE_REJECTION_CODES.includes(entry.code)) return 'invalid_rejected'
  }
  return null
}

function buildHideBatchResponse({ hidden, rejected }) {
  invariant(Array.isArray(rejected), 'rejected')
  const out = { hidden, rejected: rejected.map((entry) => ({ index: entry.index, code: entry.code })) }
  const problem = checkHideResponse(out)
  invariant(problem === null, `hide batch response: ${problem}`)
  return out
}

function parseHideBatchResponse(raw) {
  const problem = checkHideResponse(raw)
  if (problem) return fail(problem)
  return {
    ok: true,
    hidden: raw.hidden,
    rejected: raw.rejected.map((entry) => ({ index: entry.index, code: entry.code })),
  }
}

module.exports = {
  MAX_INGEST_BODY_BYTES,
  MAX_INGEST_EVENTS,
  MAX_REBUILD_ROWS,
  MAX_HIDE_ITEMS,
  HIDE_REJECTION_CODES,
  MAX_CURSOR_LENGTH,
  MIN_MS,
  MAX_MS,
  MAX_TITLE_BYTES,
  MAX_CHAT_ID,
  MAX_STATE,
  MAX_ACTIVE_TASK_ID,
  MAX_SESSION_KEY,
  MAX_HOST_REF,
  MAX_MCP_SERVER_NAME,
  MAX_REQUEST_ID,
  MAX_INT32,
  MAX_ATTEMPTS,
  SESSION_CATALOG_DEFAULT_LIMIT,
  SESSION_CATALOG_MAX_LIMIT,
  HOST_EPOCH_PATTERN,
  HOST_REF_PATTERN,
  NONCE_PATTERN,
  REBUILD_REQUEST_ANNOTATION,
  REBUILD_RESULT_ANNOTATION,
  REBUILD_STATUSES,
  REBUILD_TERMINAL_STATUSES,
  REBUILD_ERRORS,
  isValidHostRef,
  isValidChatId,
  isValidNonce,
  parseHostEpoch,
  parseSessionKey,
  validateCatalogEvent,
  validateCatalogRow,
  checkEventBinding,
  serializeCatalogEvent,
  serializeCatalogRow,
  parseIngestBatch,
  buildIngestResponse,
  parseIngestResponse,
  buildInvalidBatchError,
  parseInvalidBatchError,
  buildBindingMismatchError,
  parseBindingMismatchError,
  buildStaleEpochError,
  parseStaleEpochError,
  serializeRebuildPhase,
  parseRebuildPhase,
  buildRebuildPoll,
  parseRebuildPoll,
  buildRebuildStartResponse,
  parseRebuildStartResponse,
  buildRebuildEndResponse,
  parseRebuildEndResponse,
  buildRebuildNotActiveError,
  parseRebuildNotActiveError,
  buildUnknownNonceError,
  parseUnknownNonceError,
  buildRebuildRegisterResponse,
  parseRebuildRegisterResponse,
  buildRebuildStatusResponse,
  parseRebuildStatusResponse,
  formatRebuildResultAnnotation,
  parseRebuildResultAnnotation,
  encodeSessionCatalogCursor,
  decodeSessionCatalogCursor,
  buildSessionCatalogPage,
  parseSessionCatalogPage,
  isValidHiddenItem,
  parseHideBatchRequest,
  buildHideBatchResponse,
  parseHideBatchResponse,
}
