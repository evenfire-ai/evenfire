export declare const MAX_INGEST_BODY_BYTES: 262144
export declare const MAX_INGEST_EVENTS: 100
export declare const MAX_REBUILD_ROWS: 500
export declare const MAX_HIDE_ITEMS: 500
export declare const MAX_CURSOR_LENGTH: 2048
export declare const MIN_MS: -210866803200000
export declare const MAX_MS: 8640000000000000
export declare const MAX_TITLE_BYTES: 512
export declare const MAX_CHAT_ID: 256
export declare const MAX_STATE: 64
export declare const MAX_ACTIVE_TASK_ID: 256
export declare const MAX_SESSION_KEY: 1024
export declare const MAX_HOST_REF: 253
export declare const MAX_MCP_SERVER_NAME: 253
export declare const MAX_REQUEST_ID: 256
export declare const MAX_INT32: 2147483647
export declare const MAX_ATTEMPTS: 3
export declare const SESSION_CATALOG_DEFAULT_LIMIT: 50
export declare const SESSION_CATALOG_MAX_LIMIT: 100
export declare const HOST_EPOCH_PATTERN: RegExp
export declare const HOST_REF_PATTERN: RegExp
export declare const NONCE_PATTERN: RegExp
export declare const REBUILD_REQUEST_ANNOTATION: 'clerum.io/session-catalog-rebuild'
export declare const REBUILD_RESULT_ANNOTATION: 'clerum.io/session-catalog-rebuild-result'

export type RebuildStatus = 'pending' | 'running' | 'completed' | 'failed' | 'superseded'
export type RebuildTerminalStatus = 'completed' | 'failed' | 'superseded'
export type RebuildError =
  | 'timeout'
  | 'incomplete_pages'
  | 'superseded'
  | 'unknown_host'
  | 'attempts_exhausted'
  | 'invalid_page'

export declare const REBUILD_STATUSES: readonly ['pending', 'running', 'completed', 'failed', 'superseded']
export declare const REBUILD_TERMINAL_STATUSES: readonly ['completed', 'failed', 'superseded']
export declare const REBUILD_ERRORS: readonly [
  'timeout',
  'incomplete_pages',
  'superseded',
  'unknown_host',
  'attempts_exhausted',
  'invalid_page',
]

/** Failure carrying one of this module's fixed reason codes (never user data). */
export interface ContractFailure {
  ok: false
  reason: string
}

// ─── identity ────────────────────────────────────────────────────────────

export declare function isValidHostRef(value: unknown): boolean
/**
 * A chatId is any clean string of 1 to 256 code points, so `.` and `..` are
 * valid chatIds for the contract. They cannot be addressed as a URL path
 * segment: URL parsers and HTTP clients resolve dot segments, and the
 * external-rest-api path guard rejects them (encoded or not) with 400. Hide
 * such a session with `POST /me/sessions/hidden`, which carries the chatId in
 * the body, not with `DELETE /me/sessions/:agent/:chatId`.
 */
export declare function isValidChatId(value: unknown): boolean
export declare function isValidNonce(value: unknown): value is string

export interface ParsedHostEpoch {
  ok: true
  hostEpoch: string
  dbId: string
  /** Canonical decimal text (no leading zeros): string equality equals numeric equality. Compare order with `epochSeqNumber`. */
  epochSeq: string
  epochSeqNumber: number
}
export declare function parseHostEpoch(value: unknown): ParsedHostEpoch | ContractFailure

export interface ParsedSessionKey {
  ok: true
  /** Lower-cased UUID. */
  userId: string
  hostRef: string
  chatId: string
}
export declare function parseSessionKey(sessionKey: unknown): ParsedSessionKey | ContractFailure

// ─── ingest ──────────────────────────────────────────────────────────────

export type CatalogEventKind = 'upsert' | 'delete'

/**
 * The MCP server whose connect the session's pending approval waits on.
 * `mcpServerName` is 1..253 and `requestId` 1..256 code points, well-formed
 * UTF-16 with no control (Cc) or format (Cf) characters. Only meaningful
 * together with `pendingApproval: true`.
 */
export interface PendingConnectV1 {
  mcpServerName: string
  requestId: string
}

/** Why an event's or row's `pendingConnect` was treated as absent. */
export type PendingConnectDropReason =
  | 'pending_connect_not_object'
  | 'invalid_pending_connect_server'
  | 'invalid_pending_connect_request_id'
  | 'pending_connect_without_approval'
  | 'pending_connect_exception'

export interface CatalogFieldsV1 {
  hostRef?: string
  userId?: string
  chatId?: string
  title?: string
  startedAt: number
  lastActivityAt: number
  turnCount: number
  messageCount: number
  state?: string | null
  activeTaskId?: string | null
  pendingApproval: boolean
  /** Never rejects the event: an invalid value is read as absent. */
  pendingConnect?: PendingConnectV1 | null
}

/** A delete carries only what the minimal tombstone needs. */
export interface CatalogDeleteFieldsV1 {
  hostRef?: string
  userId?: string
  chatId?: string
  startedAt: number
  lastActivityAt: number
}

export interface CatalogUpsertEventV1 {
  version: number
  kind: 'upsert'
  sessionKey: string
  fields: CatalogFieldsV1
}

export interface CatalogDeleteEventV1 {
  version: number
  kind: 'delete'
  sessionKey: string
  fields: CatalogDeleteFieldsV1
}

export type CatalogEventV1 = CatalogUpsertEventV1 | CatalogDeleteEventV1

export interface CatalogRowV1 {
  version: number
  sessionKey: string
  fields: CatalogFieldsV1
}

export interface CatalogSessionInput {
  userId: string
  hostRef: string
  chatId: string
  title?: string | null
  startedAtMs: number | Date
  lastActivityAtMs: number | Date
  turnCount: number
  messageCount: number
  state?: string | null
  activeTaskId?: string | null
  pendingApproval: boolean
  pendingConnect?: PendingConnectV1 | null
}

export interface CatalogDeleteSessionInput {
  userId: string
  hostRef: string
  chatId: string
  startedAtMs: number | Date
  lastActivityAtMs: number | Date
}

export interface DeclaredSessionIdentity {
  hostRef?: string
  userId?: string
  chatId?: string
}

export interface ParsedCatalogEvent {
  version: number
  kind: CatalogEventKind
  sessionKey: string
  /** Lower-cased UUID parsed from sessionKey. */
  userId: string
  hostRef: string
  chatId: string
  title: string | null
  startedAtMs: number
  lastActivityAtMs: number
  turnCount: number
  messageCount: number
  state: string | null
  activeTaskId: string | null
  pendingApproval: boolean
  /** Null when absent or dropped; never set without `pendingApproval: true`. */
  pendingConnect: PendingConnectV1 | null
  /** Set when a sent `pendingConnect` was dropped; the event itself stays valid. */
  pendingConnectDropped: PendingConnectDropReason | null
  /** hostRef/userId/chatId exactly as sent in `fields`, for checkEventBinding. */
  declared: DeclaredSessionIdentity
}

export type ValidateCatalogEventResult = { ok: true; event: ParsedCatalogEvent } | ContractFailure

/** Never throws: a JS exception while validating is reported as an invalid event. */
export declare function validateCatalogEvent(raw: unknown): ValidateCatalogEventResult
/** Validates a snapshot row with the upsert rules; the parsed kind is 'upsert'. */
export declare function validateCatalogRow(raw: unknown): ValidateCatalogEventResult

export type EventBindingResult = { ok: true } | { ok: false; code: 'host_binding_mismatch' | 'fields_mismatch' }
export declare function checkEventBinding(
  parsed: Pick<ParsedCatalogEvent, 'hostRef' | 'userId' | 'chatId' | 'declared'>,
  hostRef: string,
): EventBindingResult

/** Pure projection; validate the result with validateCatalogEvent before sending. */
export declare function serializeCatalogEvent(input: {
  kind: 'upsert'
  version: number
  session: CatalogSessionInput
}): CatalogUpsertEventV1
export declare function serializeCatalogEvent(input: {
  kind: 'delete'
  version: number
  session: CatalogDeleteSessionInput
}): CatalogDeleteEventV1
export declare function serializeCatalogEvent(input: {
  kind: CatalogEventKind
  version: number
  session: CatalogSessionInput
}): CatalogEventV1
/** Pure projection; validate the result with validateCatalogRow before sending. */
export declare function serializeCatalogRow(session: CatalogSessionInput, version: number): CatalogRowV1

export interface IngestBatchV1 {
  hostEpoch: string
  events: CatalogEventV1[]
}

export interface ParsedIngestBatch {
  hostEpoch: string
  dbId: string
  epochSeq: string
  epochSeqNumber: number
  events: ParsedCatalogEvent[]
}

export interface InvalidIngestBatch {
  ok: false
  error: 'invalid_catalog_batch'
  /** Present only for a per-event failure; absent for an envelope failure. */
  eventIndex?: number
  reason: string
}

export declare function parseIngestBatch(raw: unknown): { ok: true; batch: ParsedIngestBatch } | InvalidIngestBatch

export interface IngestResponseV1 {
  appliedThroughVersion: number
  /**
   * The highest version control-api knows for the Host within the current
   * epoch: the larger of the highest live version it applied and the highest
   * version among the snapshot rows it accepted. It can therefore exceed the
   * watermark of the live batch being answered while a rebuild is running, so
   * a value above that watermark alone does not prove the Host lost commits.
   */
  lastAppliedVersion: number
}
export declare function buildIngestResponse(input: IngestResponseV1): IngestResponseV1
export declare function parseIngestResponse(raw: unknown): ({ ok: true } & IngestResponseV1) | ContractFailure

export interface InvalidBatchErrorV1 {
  error: 'invalid_catalog_batch'
  eventIndex?: number
  reason?: string
}
/**
 * Bound of `eventIndex`: an ingest batch (MAX_INGEST_EVENTS, the default) or a
 * rebuild page (MAX_REBUILD_ROWS). Producer and reader pass the same context.
 */
export interface EventIndexContext {
  maxItems?: typeof MAX_INGEST_EVENTS | typeof MAX_REBUILD_ROWS
}
export declare function buildInvalidBatchError(
  input?: { eventIndex?: number; reason?: string },
  options?: EventIndexContext,
): InvalidBatchErrorV1
export declare function parseInvalidBatchError(
  raw: unknown,
  options?: EventIndexContext,
): ({ ok: true } & InvalidBatchErrorV1) | ContractFailure

export interface BindingMismatchErrorV1 {
  error: 'host_binding_mismatch'
  eventIndex: number
}
export declare function buildBindingMismatchError(
  eventIndex: number,
  options?: EventIndexContext,
): BindingMismatchErrorV1
export declare function parseBindingMismatchError(
  raw: unknown,
  options?: EventIndexContext,
): ({ ok: true } & BindingMismatchErrorV1) | ContractFailure

export interface StaleEpochErrorV1 {
  error: 'stale_epoch'
  currentEpochSeq: number
}
export declare function buildStaleEpochError(currentEpochSeq: number): StaleEpochErrorV1
export declare function parseStaleEpochError(raw: unknown): ({ ok: true } & StaleEpochErrorV1) | ContractFailure

// ─── rebuild ─────────────────────────────────────────────────────────────

export interface RebuildStartPhaseV1 {
  phase: 'start'
  nonce: string
  hostEpoch: string
  snapshotVersion: number
}
export interface RebuildRowsPhaseV1 {
  phase: 'rows'
  nonce: string
  attempt: number
  pageSeq: number
  rows: CatalogRowV1[]
}
export interface RebuildEndPhaseV1 {
  phase: 'end'
  nonce: string
  attempt: number
  pageCount: number
}
export type RebuildPhaseV1 = RebuildStartPhaseV1 | RebuildRowsPhaseV1 | RebuildEndPhaseV1

export interface ParsedRebuildStartPhase extends RebuildStartPhaseV1 {
  dbId: string
  epochSeq: string
  epochSeqNumber: number
}
export interface ParsedRebuildRowsPhase {
  phase: 'rows'
  nonce: string
  attempt: number
  pageSeq: number
  /** Empty whenever rowError is set: an invalid row rejects the whole page. */
  rows: ParsedCatalogEvent[]
  rowError: { rowIndex: number; reason: string } | null
}
export type ParsedRebuildEndPhase = RebuildEndPhaseV1
export type ParsedRebuildPhase = ParsedRebuildStartPhase | ParsedRebuildRowsPhase | ParsedRebuildEndPhase

/** Throws TypeError on any invalid phase or row: this is the producer side. */
export declare function serializeRebuildPhase<P extends RebuildPhaseV1>(phase: P): P
export declare function parseRebuildPhase(raw: unknown): { ok: true; phase: ParsedRebuildPhase } | ContractFailure

export interface RebuildPollV1 {
  nonce: string
  /** 0 while the rebuild is pending (before any start). */
  attempt: number
  /** `<dbId>.<seq>` of the current epoch, or null when none was adopted. */
  currentEpoch: string | null
}
export declare function buildRebuildPoll(input: RebuildPollV1): RebuildPollV1
export declare function parseRebuildPoll(raw: unknown): ({ ok: true } & RebuildPollV1) | ContractFailure

export interface RebuildStartResponseV1 {
  attempt: number
}
export declare function buildRebuildStartResponse(input: RebuildStartResponseV1): RebuildStartResponseV1
export declare function parseRebuildStartResponse(
  raw: unknown,
): ({ ok: true } & RebuildStartResponseV1) | ContractFailure

export interface RebuildEndResponseV1 {
  status: RebuildTerminalStatus
  rowCount: number | null
  error: RebuildError | null
}
export declare function buildRebuildEndResponse(input: RebuildEndResponseV1): RebuildEndResponseV1
export declare function parseRebuildEndResponse(raw: unknown): ({ ok: true } & RebuildEndResponseV1) | ContractFailure

export interface RebuildNotActiveErrorV1 {
  error: 'rebuild_not_active'
  status: RebuildStatus
  rebuildError: RebuildError | null
}
export declare function buildRebuildNotActiveError(input: {
  status: RebuildStatus
  rebuildError: RebuildError | null
}): RebuildNotActiveErrorV1
export declare function parseRebuildNotActiveError(
  raw: unknown,
): ({ ok: true } & RebuildNotActiveErrorV1) | ContractFailure

export interface UnknownNonceErrorV1 {
  error: 'unknown_nonce'
}
export declare function buildUnknownNonceError(): UnknownNonceErrorV1
export declare function parseUnknownNonceError(raw: unknown): ({ ok: true } & UnknownNonceErrorV1) | ContractFailure

export interface RebuildRegisterResponseV1 {
  status: RebuildStatus
  latest: { nonce: string; status: RebuildStatus }
}
export declare function buildRebuildRegisterResponse(input: RebuildRegisterResponseV1): RebuildRegisterResponseV1
export declare function parseRebuildRegisterResponse(
  raw: unknown,
): ({ ok: true } & RebuildRegisterResponseV1) | ContractFailure

export interface RebuildStatusResponseV1 {
  nonce: string
  status: RebuildStatus
  attempt: number
  rowCount: number | null
  error: RebuildError | null
  /** ISO-8601 UTC with milliseconds, or null. */
  completedAt: string | null
  needsRebuild: boolean
}
export declare function buildRebuildStatusResponse(input: RebuildStatusResponseV1): RebuildStatusResponseV1
export declare function parseRebuildStatusResponse(
  raw: unknown,
): ({ ok: true } & RebuildStatusResponseV1) | ContractFailure

/** Throws for a non-terminal status: only terminal results are ever written. */
export declare function formatRebuildResultAnnotation(input: {
  nonce: string
  status: RebuildTerminalStatus
  rowCount?: number | null
  error?: RebuildError | null
}): string
export declare function parseRebuildResultAnnotation(value: unknown):
  | { ok: true; nonce: string; status: RebuildTerminalStatus; rowCount: number; error: RebuildError | null }
  | ContractFailure

// ─── read ────────────────────────────────────────────────────────────────

export interface SessionCatalogItemV1 {
  agent: string
  chatId: string
  title?: string
  /** ISO-8601 UTC with milliseconds (`Date#toISOString`). */
  lastActivityAt: string
  turnCount: number
  messageCount: number
  state: string | null
  activeTaskId?: string
  pendingApproval: boolean
  /** Present only with `pendingApproval: true` and a valid pair. */
  pendingConnect?: PendingConnectV1
}

export interface SessionCatalogPageV1 {
  items: SessionCatalogItemV1[]
  /** Opaque: clients forward it unchanged. */
  nextCursor?: string
}

export interface SessionCatalogQuery {
  userId: string
  teamId?: string | null
  agent?: string | null
}

export interface SessionCatalogDbRow {
  hostRef: string
  chatId: string
  title: string | null
  lastActivityAt: Date | number
  turnCount: number
  messageCount: number
  state: string | null
  activeTaskId: string | null
  pendingApproval: boolean
  /** An invalid pair, or one without `pendingApproval`, is omitted from the item. */
  pendingConnect?: PendingConnectV1 | null
}

export interface SessionCatalogCursorPosition {
  /** last_activity_at in integer ms. */
  t: number
  h: string
  c: string
}

/** `rows` must be fetched with LIMIT limit + 1; the extra row only signals a next page. */
export declare function buildSessionCatalogPage(
  rows: readonly SessionCatalogDbRow[],
  query: SessionCatalogQuery & { limit: number },
): SessionCatalogPageV1
export declare function parseSessionCatalogPage(
  raw: unknown,
): { ok: true; items: SessionCatalogItemV1[]; nextCursor?: string; dropped: number } | ContractFailure

/** Server-side only (lazily requires node:crypto). */
export declare function encodeSessionCatalogCursor(
  position: SessionCatalogCursorPosition,
  query: SessionCatalogQuery,
): string
/** Server-side only (lazily requires node:crypto). */
export declare function decodeSessionCatalogCursor(
  raw: unknown,
  query: SessionCatalogQuery,
): ({ ok: true } & SessionCatalogCursorPosition) | { ok: false; error: 'invalid_cursor' }

// ─── hide ────────────────────────────────────────────────────────────────

export interface HiddenItemV1 {
  agent: string
  chatId: string
}
export declare function isValidHiddenItem(item: unknown): item is HiddenItemV1

export interface HideBatchRequestV1 {
  items: HiddenItemV1[]
}
export declare function parseHideBatchRequest(raw: unknown): { ok: true; items: unknown[] } | ContractFailure

/** `hidden_limit`: the user already has as many hidden sessions as the server keeps. */
export type HideRejectionCode = 'invalid_item' | 'hidden_limit'
export declare const HIDE_REJECTION_CODES: readonly HideRejectionCode[]

export interface HideBatchResponseV1 {
  hidden: number
  rejected: Array<{ index: number; code: HideRejectionCode }>
}
export declare function buildHideBatchResponse(input: HideBatchResponseV1): HideBatchResponseV1
export declare function parseHideBatchResponse(raw: unknown): ({ ok: true } & HideBatchResponseV1) | ContractFailure
