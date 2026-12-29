import type { Pool } from 'pg'
import {
  MAX_ATTEMPTS,
  type ParsedCatalogEvent,
  type ParsedRebuildEndPhase,
  type ParsedRebuildPhase,
  type ParsedRebuildRowsPhase,
  type ParsedRebuildStartPhase,
  REBUILD_RESULT_ANNOTATION,
  REBUILD_TERMINAL_STATUSES,
  type RebuildError,
  type RebuildStatus,
  type RebuildTerminalStatus,
  formatRebuildResultAnnotation,
} from '@clerum/session-catalog-contract'
import { config } from '../../config.js'
import { type DbTransactionClient, pool as corePool, withTransaction } from '../../db.js'
import type { K8sGateway } from '../../k8s.js'
import { type Logger, rootLogger } from '../../observability/logger.js'
import {
  sessionCatalogEpochAdoptedTotal,
  sessionCatalogIngestDroppedTotal,
  sessionCatalogPendingConnectDroppedTotal,
  sessionCatalogRebuildTotal,
  sessionCatalogResultAnnotationFailedTotal,
  sessionCatalogTitleUnavailableTotal,
} from '../../observability/metrics.js'
import { type HostWakeActionResult, executeHostWake } from '../hostWakeAction.js'
import {
  type SessionCatalogHostRow,
  adoptHostEpoch,
  decideEpoch,
  lockSessionCatalogHost,
  msToTimestamptz,
  resolveTitleCrypto,
} from './ingestService.js'
import {
  type EncryptedTitle,
  type SessionCatalogTitleCryptoConfig,
  encryptTitle,
} from './titleCrypto.js'

const moduleLog = rootLogger.child({ module: 'session-catalog' })

export type SessionCatalogRebuildGateway = Pick<
  K8sGateway,
  'getResource' | 'patchAnnotationMonotonic' | 'patchResourceAnnotations'
>

export type SessionCatalogRebuildDeps = {
  gateway: SessionCatalogRebuildGateway
  /** Defaults to executeHostWake on `gateway`, the single wake path. */
  wake?: (hostRef: string) => Promise<HostWakeActionResult>
  pool?: Pool
  titleCrypto?: SessionCatalogTitleCryptoConfig
  /** The request's logger, so these lines keep its correlationId. */
  log?: Logger
  timeoutMs?: number
  /** Defaults to MAX_PAGES_PER_REBUILD; lowered only by tests. */
  maxPagesPerRebuild?: number
}

// pages_received grows by one entry per distinct pageSeq, under the Host lock,
// for as long as the rebuild lives, and an empty page is valid: without a cap
// a Host could grow it towards 2^31 entries. 10,000 pages covers two million
// sessions at the rebuilder's 200 rows per page, or one million if every page
// had to be split in two under the body cap: far above any real Host.
export const MAX_PAGES_PER_REBUILD = 10_000

type RebuildRow = {
  nonce: string
  status: RebuildStatus
  attempt: number
  snapshot_epoch: string | null
  snapshot_version: string | null
  pages_received: number[]
  row_count: number | null
  error: RebuildError | null
  completed_at: Date | null
  expired: boolean
}

export type RebuildView = {
  nonce: string
  status: RebuildStatus
  attempt: number
  rowCount: number | null
  error: RebuildError | null
  completedAt: string | null
}

/** Status changes made inside one transaction, acted on after it commits. */
type Transitions = { entered: RebuildStatus[]; terminalNonces: string[] }

function newTransitions(): Transitions {
  return { entered: [], terminalNonces: [] }
}

function isTerminal(status: RebuildStatus): status is RebuildTerminalStatus {
  return (REBUILD_TERMINAL_STATUSES as readonly string[]).includes(status)
}

function isActive(status: RebuildStatus): boolean {
  return status === 'pending' || status === 'running'
}

function view(row: RebuildRow): RebuildView {
  return {
    nonce: row.nonce,
    status: row.status,
    attempt: row.attempt,
    rowCount: row.row_count,
    error: row.error,
    completedAt: row.completed_at ? row.completed_at.toISOString() : null,
  }
}

// `deadlineParam` is the placeholder of the timeout in milliseconds.
function rebuildColumns(deadlineParam: string): string {
  return `nonce, status, attempt, snapshot_epoch, snapshot_version::text,
    pages_received, row_count, error, completed_at,
    (status IN ('pending','running')
       AND registered_at < now() - (${deadlineParam}::bigint * interval '1 millisecond')) AS expired`
}

// The latest rebuild of a Host is the active one when there is one (at most
// one: registration supersedes under the Host lock). Otherwise it is the most
// recently registered: registered_at is set with clock_timestamp() after the
// Host lock is taken, so it follows the real order of registration, also once
// every rebuild is terminal. now() would not: it is the start of the
// registering transaction, and one that began earlier and waited for the lock
// would insert its rebuild below the one it superseded.
const LATEST_ORDER = `(status IN ('pending','running')) DESC, registered_at DESC, nonce DESC`

function timeoutMs(deps: SessionCatalogRebuildDeps): number {
  return deps.timeoutMs ?? config.sessionCatalogRebuildTimeoutMs
}

async function lockRebuild(
  db: DbTransactionClient,
  hostRef: string,
  nonce: string,
  deadlineMs: number
): Promise<RebuildRow | null> {
  const result = await db.query(
    `SELECT ${rebuildColumns('$3')} FROM session_catalog_rebuilds
      WHERE host_ref = $1 AND nonce = $2 FOR UPDATE`,
    [hostRef, nonce, deadlineMs]
  )
  return (result.rows[0] as RebuildRow | undefined) ?? null
}

async function lockLatestRebuild(
  db: DbTransactionClient,
  hostRef: string,
  deadlineMs: number,
  options: { activeOnly: boolean }
): Promise<RebuildRow | null> {
  const filter = options.activeOnly ? `AND status IN ('pending','running')` : ''
  const result = await db.query(
    `SELECT ${rebuildColumns('$2')} FROM session_catalog_rebuilds
      WHERE host_ref = $1 ${filter}
      ORDER BY ${LATEST_ORDER} LIMIT 1 FOR UPDATE`,
    [hostRef, deadlineMs]
  )
  return (result.rows[0] as RebuildRow | undefined) ?? null
}

async function finish(
  db: DbTransactionClient,
  hostRef: string,
  row: RebuildRow,
  status: 'failed' | 'superseded' | 'completed',
  fields: { error: RebuildError | null; rowCount: number | null },
  transitions: Transitions
): Promise<RebuildRow> {
  const result = await db.query(
    `UPDATE session_catalog_rebuilds
        SET status = $3, error = $4, row_count = $5, completed_at = now()
      WHERE host_ref = $1 AND nonce = $2
      RETURNING completed_at`,
    [hostRef, row.nonce, status, fields.error, fields.rowCount]
  )
  transitions.entered.push(status)
  transitions.terminalNonces.push(row.nonce)
  return {
    ...row,
    status,
    error: fields.error,
    row_count: fields.rowCount,
    completed_at: (result.rows[0] as { completed_at: Date }).completed_at,
    expired: false,
  }
}

// The absolute deadline counts from registration and no start restarts it,
// so a nonce cannot stay alive forever through abandons and restarts. It is
// applied lazily by whoever reads the rebuild under the locks.
async function expireIfDue(
  db: DbTransactionClient,
  hostRef: string,
  row: RebuildRow,
  transitions: Transitions
): Promise<RebuildRow> {
  if (!row.expired) return row
  return finish(db, hostRef, row, 'failed', { error: 'timeout', rowCount: null }, transitions)
}

function recordTransitions(transitions: Transitions): void {
  for (const status of transitions.entered) sessionCatalogRebuildTotal.inc({ status })
}

function logFor(deps: SessionCatalogRebuildDeps): Logger {
  return deps.log ?? moduleLog
}

/**
 * Writes the result annotation of `(hostRef, nonce)` from a fresh read after
 * the commit, and only when that read is terminal: a pending or running value
 * is never projected. The merge patch is blind; with several writers the value
 * converges to the last one, and every later HCC status read rewrites it.
 * Failures are logged and counted, never raised.
 */
export async function writeRebuildResultAnnotation(
  hostRef: string,
  nonce: string,
  deps: SessionCatalogRebuildDeps
): Promise<void> {
  const log = logFor(deps)
  try {
    const result = await (deps.pool ?? corePool).query(
      `SELECT status, row_count, error FROM session_catalog_rebuilds
        WHERE host_ref = $1 AND nonce = $2`,
      [hostRef, nonce]
    )
    const row = result.rows[0] as
      | { status: RebuildStatus; row_count: number | null; error: RebuildError | null }
      | undefined
    if (!row || !isTerminal(row.status)) return
    await deps.gateway.patchResourceAnnotations(
      'hosts',
      hostRef,
      {
        [REBUILD_RESULT_ANNOTATION]: formatRebuildResultAnnotation({
          nonce,
          status: row.status,
          rowCount: row.row_count,
          error: row.error,
        }),
      },
      config.hostsNamespace
    )
  } catch (err) {
    sessionCatalogResultAnnotationFailedTotal.inc()
    log.warn(
      { err, hostRef, nonce, reason: 'result_annotation_failed' },
      'session catalog could not write the rebuild result annotation'
    )
  }
}

async function afterCommit(
  hostRef: string,
  transitions: Transitions,
  deps: SessionCatalogRebuildDeps
): Promise<void> {
  recordTransitions(transitions)
  for (const nonce of transitions.terminalNonces) {
    await writeRebuildResultAnnotation(hostRef, nonce, deps)
  }
}

// A Host that does not exist fails a rebuild that is still pending. One that
// a start already moved to running is left alone: the Host is there.
async function failUnknownHost(
  hostRef: string,
  nonce: string,
  deps: SessionCatalogRebuildDeps
): Promise<RebuildView | null> {
  const transitions = newTransitions()
  const updated = await withTransaction(async db => {
    await lockSessionCatalogHost(db, hostRef, { create: false })
    const row = await lockRebuild(db, hostRef, nonce, timeoutMs(deps))
    if (!row || row.status !== 'pending') return null
    return view(
      await finish(
        db,
        hostRef,
        row,
        'failed',
        { error: 'unknown_host', rowCount: null },
        transitions
      )
    )
  }, deps.pool ?? corePool)
  await afterCommit(hostRef, transitions, deps)
  return updated
}

/**
 * Wakes the Host for an active rebuild. A wake that says the Host does not
 * exist fails a still-pending rebuild; a Kubernetes error is logged and the
 * rebuild stays pending for the next HCC status read to retry.
 */
async function wakeForRebuild(
  hostRef: string,
  nonce: string,
  deps: SessionCatalogRebuildDeps
): Promise<RebuildView | null> {
  let result: HostWakeActionResult
  try {
    result = await (deps.wake ?? (ref => executeHostWake(deps.gateway, ref)))(hostRef)
  } catch (err) {
    logFor(deps).warn(
      { err, hostRef, nonce, reason: 'wake_failed' },
      'session catalog could not wake the Host for a rebuild'
    )
    return null
  }
  if (result.kind !== 'unknown') return null
  return failUnknownHost(hostRef, nonce, deps)
}

// ─── HCC: register and status ──────────────────────────────────────────────

export type RegisterRebuildOutcome = {
  created: boolean
  status: RebuildStatus
  latest: { nonce: string; status: RebuildStatus }
}

/**
 * Registers `(hostRef, nonce)`. Idempotent on the pair. A new nonce
 * supersedes the active rebuild of the Host under the Host lock, so there is
 * never more than one active. `latest` lets HCC keep reading the active one
 * even when the request annotation went back to an older nonce.
 */
export async function registerSessionCatalogRebuild(
  hostRef: string,
  nonce: string,
  deps: SessionCatalogRebuildDeps
): Promise<RegisterRebuildOutcome> {
  const transitions = newTransitions()
  const deadline = timeoutMs(deps)
  const outcome = await withTransaction(async db => {
    await lockSessionCatalogHost(db, hostRef, { create: true })
    const existing = await lockRebuild(db, hostRef, nonce, deadline)
    if (!existing) {
      const active = await lockLatestRebuild(db, hostRef, deadline, { activeOnly: true })
      if (active) {
        await finish(
          db,
          hostRef,
          active,
          'superseded',
          { error: 'superseded', rowCount: null },
          transitions
        )
      }
      await db.query(
        `INSERT INTO session_catalog_rebuilds (host_ref, nonce, status, registered_at)
         VALUES ($1, $2, 'pending', clock_timestamp())`,
        [hostRef, nonce]
      )
      transitions.entered.push('pending')
    }
    const latest = (await lockLatestRebuild(db, hostRef, deadline, { activeOnly: false }))!
    return {
      created: !existing,
      status: existing ? existing.status : ('pending' as const),
      latest: { nonce: latest.nonce, status: latest.status },
    }
  }, deps.pool ?? corePool)
  await afterCommit(hostRef, transitions, deps)

  if (outcome.status !== 'pending') return outcome
  const failed = await wakeForRebuild(hostRef, nonce, deps)
  if (!failed) return outcome
  return {
    ...outcome,
    status: failed.status,
    latest: outcome.latest.nonce === nonce ? { nonce, status: failed.status } : outcome.latest,
  }
}

export type RebuildStatusOutcome = RebuildView & { needsRebuild: boolean }

/**
 * HCC's status read of the latest rebuild of a Host. It applies the absolute
 * deadline even when the Host never comes back, wakes the Host again while the
 * rebuild is active (a no-op for an active Host, and it wakes one suspended
 * mid-run), and rewrites the result annotation while it is terminal.
 * Null when the Host has no rebuild.
 */
export async function readSessionCatalogRebuildStatus(
  hostRef: string,
  deps: SessionCatalogRebuildDeps
): Promise<RebuildStatusOutcome | null> {
  const transitions = newTransitions()
  const deadline = timeoutMs(deps)
  const outcome = await withTransaction(async db => {
    const host = await lockSessionCatalogHost(db, hostRef, { create: false })
    if (!host) return null
    const latest = await lockLatestRebuild(db, hostRef, deadline, { activeOnly: false })
    if (!latest) return null
    const row = await expireIfDue(db, hostRef, latest, transitions)
    return { ...view(row), needsRebuild: host.needs_rebuild }
  }, deps.pool ?? corePool)
  recordTransitions(transitions)
  if (!outcome) return null

  if (isActive(outcome.status)) {
    const failed = await wakeForRebuild(hostRef, outcome.nonce, deps)
    return failed ? { ...failed, needsRebuild: outcome.needsRebuild } : outcome
  }
  // Rewriting the same value is a no-op merge patch; doing it on every read
  // repairs an annotation that a failed or out-of-order write left behind.
  await writeRebuildResultAnnotation(hostRef, outcome.nonce, deps)
  return outcome
}

// ─── mcp-host: poll and phases ─────────────────────────────────────────────

export type RebuildPollOutcome = { nonce: string; attempt: number; currentEpoch: string | null }

function currentEpoch(host: SessionCatalogHostRow): string | null {
  if (host.current_db_id === null || host.current_epoch_seq === null) return null
  return `${host.current_db_id}.${host.current_epoch_seq}`
}

/**
 * The Host's poll: its active rebuild with the current epoch, so the rebuilder
 * rotates above it before `start`. Null when there is nothing to run,
 * including a rebuild this read just timed out.
 */
export async function pollSessionCatalogRebuild(
  hostRef: string,
  deps: SessionCatalogRebuildDeps
): Promise<RebuildPollOutcome | null> {
  const transitions = newTransitions()
  const outcome = await withTransaction(async db => {
    const host = await lockSessionCatalogHost(db, hostRef, { create: false })
    if (!host) return null
    const active = await lockLatestRebuild(db, hostRef, timeoutMs(deps), { activeOnly: true })
    if (!active) return null
    const row = await expireIfDue(db, hostRef, active, transitions)
    if (!isActive(row.status)) return null
    return { nonce: row.nonce, attempt: row.attempt, currentEpoch: currentEpoch(host) }
  }, deps.pool ?? corePool)
  await afterCommit(hostRef, transitions, deps)
  return outcome
}

/** `rowIndex` is absent for a fault of the page as a whole. */
export type PageProblem = { status: 400 | 403; rowIndex?: number; reason: string }

export type RebuildPhaseOutcome =
  | { kind: 'started'; attempt: number }
  | { kind: 'page_accepted' }
  | {
      kind: 'ended'
      status: RebuildTerminalStatus
      rowCount: number | null
      error: RebuildError | null
    }
  | { kind: 'not_active'; status: RebuildStatus; rebuildError: RebuildError | null }
  | { kind: 'unknown_nonce' }
  | { kind: 'stale_epoch'; currentEpochSeq: number }
  | { kind: 'invalid_page'; problem: PageProblem }

function notActive(row: RebuildRow): RebuildPhaseOutcome {
  return { kind: 'not_active', status: row.status, rebuildError: row.error }
}

type PhaseContext = {
  db: DbTransactionClient
  hostRef: string
  host: SessionCatalogHostRow
  row: RebuildRow
  transitions: Transitions
  deps: SessionCatalogRebuildDeps
}

async function applyStart(
  ctx: PhaseContext,
  phase: ParsedRebuildStartPhase
): Promise<RebuildPhaseOutcome> {
  const { db, hostRef, host, row, transitions } = ctx
  if (!isActive(row.status)) return notActive(row)
  // A retry of the start that already committed (a 5xx whose original went
  // through) gets the same attempt; only a rotated epoch is a new attempt.
  if (
    row.status === 'running' &&
    row.snapshot_epoch === phase.hostEpoch &&
    Number(row.snapshot_version) === phase.snapshotVersion
  ) {
    return { kind: 'started', attempt: row.attempt }
  }
  // The epoch is decided before the cap: a late start of an abandoned attempt
  // (q < S) is rejected without spending the cap, so it cannot fail the
  // attempt that is running now. Only a start that would be accepted counts.
  const decision = decideEpoch(host, phase)
  if (decision === 'stale') {
    return { kind: 'stale_epoch', currentEpochSeq: Number(host.current_epoch_seq) }
  }
  if (row.attempt >= MAX_ATTEMPTS) {
    const failed = await finish(
      db,
      hostRef,
      row,
      'failed',
      { error: 'attempts_exhausted', rowCount: null },
      transitions
    )
    return notActive(failed)
  }
  if (decision === 'adopt') {
    await adoptHostEpoch(db, hostRef, phase)
    sessionCatalogEpochAdoptedTotal.inc()
  }
  const result = await db.query(
    `UPDATE session_catalog_rebuilds
        SET attempt = attempt + 1, status = 'running', started_at = now(),
            snapshot_epoch = $3, snapshot_version = $4::bigint, pages_received = '{}'
      WHERE host_ref = $1 AND nonce = $2
      RETURNING attempt`,
    [hostRef, row.nonce, phase.hostEpoch, phase.snapshotVersion]
  )
  transitions.entered.push('running')
  return { kind: 'started', attempt: (result.rows[0] as { attempt: number }).attempt }
}

// Rows and end belong to one attempt of one epoch: an older attempt is not
// active, and a snapshot of an epoch that is no longer current is stale
// (another process of the Host rotated and adopted a newer one; its start
// raises the attempt). Neither case changes the rebuild.
function checkAttemptAndEpoch(ctx: PhaseContext, attempt: number): RebuildPhaseOutcome | null {
  const { host, row } = ctx
  if (row.status !== 'running' || row.attempt !== attempt) return notActive(row)
  if (row.snapshot_epoch !== currentEpoch(host)) {
    return { kind: 'stale_epoch', currentEpochSeq: Number(host.current_epoch_seq) }
  }
  return null
}

// Rule R′: a snapshot row is always marked with the attempt, so the swap keeps
// it; its fields are written only when it is at least as new as the stored
// row of the same epoch. A snapshot row read at W_p already reflects every
// live event with version ≤ W_p; live events above W_p came after the read.
// The "no row ⇒ ignore if processed" rule does not apply: W_p can be below
// last_applied_version and is still valid data.
const SNAPSHOT_FIELDS_WIN = `s.host_epoch <> EXCLUDED.host_epoch OR EXCLUDED.version >= s.version`

function keepUnlessWins(column: string): string {
  return `${column} = CASE WHEN ${SNAPSHOT_FIELDS_WIN} THEN EXCLUDED.${column} ELSE s.${column} END`
}

const SNAPSHOT_ROW_SQL = `
  WITH existing AS (
    SELECT host_epoch, version FROM session_catalog
     WHERE host_ref = $1 AND user_id = $2::uuid AND chat_id = $3
  ), written AS (
    INSERT INTO session_catalog AS s (
      host_ref, user_id, chat_id, host_epoch, version,
      title_ct, title_nonce, title_key_version, started_at, last_activity_at,
      turn_count, message_count, state, active_task_id, pending_approval,
      pending_connect_server, pending_connect_request_id,
      deleted_at, rebuild_mark, updated_at
    )
    VALUES ($1, $2::uuid, $3, $4, $5::bigint,
            $7::bytea, $8::bytea, $9, ${msToTimestamptz('$10')}, ${msToTimestamptz('$11')},
            $12, $13, $14, $15, $16,
            $17, $18,
            NULL, $6, now())
    ON CONFLICT (host_ref, user_id, chat_id) DO UPDATE SET
      ${[
        'title_ct',
        'title_nonce',
        'title_key_version',
        'started_at',
        'last_activity_at',
        'turn_count',
        'message_count',
        'state',
        'active_task_id',
        'pending_approval',
        'pending_connect_server',
        'pending_connect_request_id',
        'deleted_at',
        'host_epoch',
        'version',
      ]
        .map(keepUnlessWins)
        .join(',\n      ')},
      rebuild_mark = EXCLUDED.rebuild_mark,
      updated_at = now()
    RETURNING 1
  )
  SELECT (NOT EXISTS (SELECT 1 FROM existing)
          OR EXISTS (SELECT 1 FROM existing e WHERE e.host_epoch <> $4 OR $5::bigint >= e.version))
         AS fields_written
    FROM written`

async function writeSnapshotRow(
  db: DbTransactionClient,
  hostEpoch: string,
  mark: string,
  row: ParsedCatalogEvent,
  title: EncryptedTitle | null
): Promise<boolean> {
  const result = await db.query(SNAPSHOT_ROW_SQL, [
    row.hostRef,
    row.userId,
    row.chatId,
    hostEpoch,
    row.version,
    mark,
    title?.ciphertext ?? null,
    title?.nonce ?? null,
    title?.keyVersion ?? null,
    row.startedAtMs,
    row.lastActivityAtMs,
    row.turnCount,
    row.messageCount,
    row.state,
    row.activeTaskId,
    row.pendingApproval,
    row.pendingConnect?.mcpServerName ?? null,
    row.pendingConnect?.requestId ?? null,
  ])
  return (result.rows[0] as { fields_written: boolean }).fields_written
}

type RowsResult = { dropped: number; titlesStoredAbsent: number; pendingConnectsDropped: number }

async function applyRows(
  ctx: PhaseContext,
  phase: ParsedRebuildRowsPhase,
  pageProblem: PageProblem | null,
  rowsResult: RowsResult
): Promise<RebuildPhaseOutcome> {
  const { db, hostRef, row, transitions, deps } = ctx
  const blocked = checkAttemptAndEpoch(ctx, phase.attempt)
  if (blocked) return blocked

  const snapshotVersion = Number(row.snapshot_version)
  const maxPages = deps.maxPagesPerRebuild ?? MAX_PAGES_PER_REBUILD
  // A repeated page (a retry after a lost answer) rewrites the same rows, so
  // what it stores as absent was already counted the first time.
  const newPage = !row.pages_received.includes(phase.pageSeq)
  const problem: PageProblem | null =
    pageProblem ??
    (() => {
      const rowIndex = phase.rows.findIndex(r => r.version < snapshotVersion)
      if (rowIndex >= 0) return { status: 400, rowIndex, reason: 'version_below_snapshot' }
      if (newPage && row.pages_received.length >= maxPages) {
        return { status: 400, reason: 'too_many_pages' }
      }
      return null
    })()
  // The rebuilder filters invalid rows before sending, so an invalid or
  // foreign page is a bug: failing the rebuild at once avoids a retry loop.
  if (problem) {
    await finish(db, hostRef, row, 'failed', { error: 'invalid_page', rowCount: null }, transitions)
    return { kind: 'invalid_page', problem }
  }

  const userIds = [...new Set(phase.rows.map(r => r.userId))]
  const known = await db.query(`SELECT id::text AS id FROM users WHERE id = ANY($1::uuid[])`, [
    userIds,
  ])
  const knownUsers = new Set((known.rows as Array<{ id: string }>).map(r => r.id))
  const titleCrypto = resolveTitleCrypto(deps)
  const mark = `${row.nonce}:${row.attempt}`
  let maxAccepted: number | null = null
  for (const snapshotRow of phase.rows) {
    // A deleted user's row is processed without a write or a mark: the swap
    // removes whatever row it had.
    if (!knownUsers.has(snapshotRow.userId)) {
      rowsResult.dropped += 1
      continue
    }
    const withheld = snapshotRow.title !== null && !titleCrypto.available
    const title =
      snapshotRow.title !== null && titleCrypto.available
        ? encryptTitle(titleCrypto, snapshotRow, snapshotRow.title)
        : null
    const fieldsWritten = await writeSnapshotRow(db, row.snapshot_epoch!, mark, snapshotRow, title)
    if (fieldsWritten && withheld && newPage) rowsResult.titlesStoredAbsent += 1
    if (fieldsWritten && newPage && snapshotRow.pendingConnectDropped !== null) {
      rowsResult.pendingConnectsDropped += 1
    }
    maxAccepted = Math.max(maxAccepted ?? 0, snapshotRow.version)
  }

  await db.query(
    `UPDATE session_catalog_rebuilds
        SET pages_received = CASE WHEN $3::int = ANY(pages_received) THEN pages_received
                                  ELSE array_append(pages_received, $3::int) END
      WHERE host_ref = $1 AND nonce = $2`,
    [hostRef, row.nonce, phase.pageSeq]
  )
  // The snapshot's W_p counts in the reported watermark (not in
  // last_applied_version, which governs "no row" and the purge), so a crash
  // that loses commits after a page still shows as a Host behind.
  if (maxAccepted !== null) {
    await db.query(
      `UPDATE session_catalog_hosts
          SET max_known_version = greatest(max_known_version, $2::bigint), updated_at = now()
        WHERE host_ref = $1`,
      [hostRef, maxAccepted]
    )
  }
  return { kind: 'page_accepted' }
}

function pagesComplete(received: number[], pageCount: number): boolean {
  if (received.length !== pageCount) return false
  return received.every(page => page >= 0 && page < pageCount)
}

async function applyEnd(
  ctx: PhaseContext,
  phase: ParsedRebuildEndPhase
): Promise<RebuildPhaseOutcome> {
  const { db, hostRef, row, transitions } = ctx
  const blocked = checkAttemptAndEpoch(ctx, phase.attempt)
  if (blocked) return blocked

  if (!pagesComplete(row.pages_received, phase.pageCount)) {
    const failed = await finish(
      db,
      hostRef,
      row,
      'failed',
      { error: 'incomplete_pages', rowCount: null },
      transitions
    )
    return { kind: 'ended', status: 'failed', rowCount: failed.row_count, error: failed.error }
  }

  const mark = `${row.nonce}:${row.attempt}`
  // Swap: the snapshot's rows (marked, possibly tombstones a newer live
  // delete won) and live rows of the snapshot epoch above V survive; rows of
  // earlier epochs and rows of this epoch at or below V that the Host no
  // longer reports go.
  await db.query(
    `DELETE FROM session_catalog
      WHERE host_ref = $1 AND rebuild_mark IS DISTINCT FROM $2
        AND (host_epoch <> $3 OR version <= $4::bigint)`,
    [hostRef, mark, row.snapshot_epoch, row.snapshot_version]
  )
  // A tombstone at or below last_applied_version can go: a late duplicate of
  // it finds no row and is ignored as already processed.
  await db.query(
    `DELETE FROM session_catalog
      WHERE host_ref = $1 AND deleted_at IS NOT NULL AND host_epoch = $2
        AND version <= (SELECT last_applied_version FROM session_catalog_hosts WHERE host_ref = $1)`,
    [hostRef, row.snapshot_epoch]
  )
  const counted = await db.query(
    `SELECT count(*)::int AS n FROM session_catalog WHERE host_ref = $1 AND rebuild_mark = $2`,
    [hostRef, mark]
  )
  const rowCount = (counted.rows[0] as { n: number }).n
  await db.query(
    `UPDATE session_catalog_hosts SET needs_rebuild = false, updated_at = now() WHERE host_ref = $1`,
    [hostRef]
  )
  await finish(db, hostRef, row, 'completed', { error: null, rowCount }, transitions)
  return { kind: 'ended', status: 'completed', rowCount, error: null }
}

export type RebuildPhaseInput = {
  phase: ParsedRebuildPhase
  /** For a rows phase: the first invalid or foreign row the route found. */
  pageProblem?: PageProblem | null
}

/**
 * One rebuild phase in one transaction, locking the Host and then the
 * rebuild, as every catalog path does. The absolute deadline is applied
 * first; a phase that finds the rebuild expired commits the timeout and
 * answers it as not active.
 */
export async function applySessionCatalogRebuildPhase(
  hostRef: string,
  input: RebuildPhaseInput,
  deps: SessionCatalogRebuildDeps
): Promise<RebuildPhaseOutcome> {
  const transitions = newTransitions()
  const rowsResult: RowsResult = { dropped: 0, titlesStoredAbsent: 0, pendingConnectsDropped: 0 }
  const { phase } = input
  const outcome = await withTransaction(async db => {
    const host = await lockSessionCatalogHost(db, hostRef, { create: false })
    if (!host) return { kind: 'unknown_nonce' } satisfies RebuildPhaseOutcome
    const locked = await lockRebuild(db, hostRef, phase.nonce, timeoutMs(deps))
    if (!locked) return { kind: 'unknown_nonce' } satisfies RebuildPhaseOutcome

    // A retried end of an attempt that already ended answers the same result
    // without a second swap.
    if (
      phase.phase === 'end' &&
      locked.attempt === phase.attempt &&
      (locked.status === 'completed' ||
        (locked.status === 'failed' && locked.error === 'incomplete_pages'))
    ) {
      return {
        kind: 'ended',
        status: locked.status,
        rowCount: locked.row_count,
        error: locked.error,
      } satisfies RebuildPhaseOutcome
    }

    const row = await expireIfDue(db, hostRef, locked, transitions)
    const ctx: PhaseContext = { db, hostRef, host, row, transitions, deps }
    switch (phase.phase) {
      case 'start':
        return applyStart(ctx, phase)
      case 'rows':
        return applyRows(ctx, phase, input.pageProblem ?? null, rowsResult)
      default:
        return applyEnd(ctx, phase)
    }
  }, deps.pool ?? corePool)

  if (rowsResult.dropped > 0) {
    sessionCatalogIngestDroppedTotal.inc(
      { reason: 'unknown_user', path: 'rebuild' },
      rowsResult.dropped
    )
  }
  if (rowsResult.titlesStoredAbsent > 0) {
    sessionCatalogTitleUnavailableTotal.inc(rowsResult.titlesStoredAbsent)
  }
  if (rowsResult.pendingConnectsDropped > 0) {
    sessionCatalogPendingConnectDroppedTotal.inc(
      { path: 'rebuild' },
      rowsResult.pendingConnectsDropped
    )
    logFor(deps).warn(
      { hostRef, reason: 'pending_connect_invalid', count: rowsResult.pendingConnectsDropped },
      'session catalog stored pendingConnect as absent'
    )
  }
  await afterCommit(hostRef, transitions, deps)
  return outcome
}
