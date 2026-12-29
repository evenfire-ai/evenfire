import type { Pool } from 'pg'
import type { ParsedCatalogEvent, ParsedIngestBatch } from '@clerum/session-catalog-contract'
import { type DbTransactionClient, pool as corePool, withTransaction } from '../../db.js'
import { type Logger, rootLogger } from '../../observability/logger.js'
import {
  type SessionCatalogIngestEventResult,
  sessionCatalogEpochAdoptedTotal,
  sessionCatalogIngestDroppedTotal,
  sessionCatalogIngestEventsTotal,
  sessionCatalogPendingConnectDroppedTotal,
  sessionCatalogTitleUnavailableTotal,
} from '../../observability/metrics.js'
import {
  type EncryptedTitle,
  type SessionCatalogTitleCryptoConfig,
  encryptTitle,
  sessionCatalogTitleCryptoConfig,
} from './titleCrypto.js'

const moduleLog = rootLogger.child({ module: 'session-catalog' })

export type SessionCatalogIngestDeps = {
  pool?: Pool
  titleCrypto?: SessionCatalogTitleCryptoConfig
  /** The request's logger, so these lines keep its correlationId. */
  log?: Logger
}

export type SessionCatalogIngestOutcome =
  | {
      kind: 'processed'
      appliedThroughVersion: number
      lastAppliedVersion: number
      epochAdopted: boolean
      counts: Record<SessionCatalogIngestEventResult, number>
      titlesStoredAbsent: number
      pendingConnectsDropped: number
    }
  | { kind: 'stale_epoch'; currentEpochSeq: number }

export type SessionCatalogHostRow = {
  current_db_id: string | null
  current_epoch_seq: string | null
  last_applied_version: string
  needs_rebuild: boolean
}

let defaultTitleCrypto: SessionCatalogTitleCryptoConfig | undefined

export function resolveTitleCrypto(deps: {
  titleCrypto?: SessionCatalogTitleCryptoConfig
}): SessionCatalogTitleCryptoConfig {
  if (deps.titleCrypto) return deps.titleCrypto
  defaultTitleCrypto ??= sessionCatalogTitleCryptoConfig()
  return defaultTitleCrypto
}

// Integer millisecond arithmetic. `ms * interval '1 millisecond'` multiplies
// in double precision on microseconds and drifts by fractions of a
// millisecond past ~2^53 µs (year 2255); whole days plus a sub-day remainder
// stay exact over the whole accepted range. `timestamp` (no zone) keeps the
// day addition independent of the session TimeZone.
export function msToTimestamptz(param: string): string {
  return (
    `(('epoch'::timestamp + (${param}::bigint / 86400000) * interval '1 day'` +
    ` + (${param}::bigint % 86400000) * interval '1 millisecond') AT TIME ZONE 'UTC')`
  )
}

// A row is written only when it exists already (rule R decides) or when the
// version is beyond everything processed in the current epoch. A missing row
// with an already-processed version is a late duplicate of something a swap or
// purge removed, and must not resurrect it.
const NOT_ALREADY_PROCESSED = `EXISTS (SELECT 1 FROM existing) OR $5::bigint > $6::bigint`

// Rule R: the current epoch beats an earlier one; within one epoch the higher
// version wins. rebuild_mark is kept as is: only snapshot rows set it.
const RULE_R = `s.host_epoch <> EXCLUDED.host_epoch OR EXCLUDED.version > s.version`

const UPSERT_EVENT_SQL = `
  WITH existing AS (
    SELECT 1 FROM session_catalog WHERE host_ref = $1 AND user_id = $2::uuid AND chat_id = $3
  ), written AS (
    INSERT INTO session_catalog AS s (
      host_ref, user_id, chat_id, host_epoch, version,
      title_ct, title_nonce, title_key_version, started_at, last_activity_at,
      turn_count, message_count, state, active_task_id, pending_approval,
      pending_connect_server, pending_connect_request_id,
      deleted_at, rebuild_mark, updated_at
    )
    SELECT $1, $2::uuid, $3, $4, $5::bigint,
           $7::bytea, $8::bytea, $9, ${msToTimestamptz('$10')}, ${msToTimestamptz('$11')},
           $12, $13, $14, $15, $16,
           $17, $18,
           NULL, NULL, now()
     WHERE ${NOT_ALREADY_PROCESSED}
    ON CONFLICT (host_ref, user_id, chat_id) DO UPDATE SET
      title_ct = EXCLUDED.title_ct,
      title_nonce = EXCLUDED.title_nonce,
      title_key_version = EXCLUDED.title_key_version,
      started_at = EXCLUDED.started_at,
      last_activity_at = EXCLUDED.last_activity_at,
      turn_count = EXCLUDED.turn_count,
      message_count = EXCLUDED.message_count,
      state = EXCLUDED.state,
      active_task_id = EXCLUDED.active_task_id,
      pending_approval = EXCLUDED.pending_approval,
      -- An upsert is the whole row, not a delta: one without a pending
      -- connect clears the pair a lower version left.
      pending_connect_server = EXCLUDED.pending_connect_server,
      pending_connect_request_id = EXCLUDED.pending_connect_request_id,
      deleted_at = NULL,
      host_epoch = EXCLUDED.host_epoch,
      version = EXCLUDED.version,
      rebuild_mark = s.rebuild_mark,
      updated_at = now()
    WHERE ${RULE_R}
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM existing) AS existed, EXISTS (SELECT 1 FROM written) AS written`

// Without a row, a delete leaves a minimal tombstone (payload timestamps,
// zero counters, no title) so a later lower version cannot recreate it.
const DELETE_EVENT_SQL = `
  WITH existing AS (
    SELECT 1 FROM session_catalog WHERE host_ref = $1 AND user_id = $2::uuid AND chat_id = $3
  ), written AS (
    INSERT INTO session_catalog AS s (
      host_ref, user_id, chat_id, host_epoch, version,
      started_at, last_activity_at, deleted_at, updated_at
    )
    SELECT $1, $2::uuid, $3, $4, $5::bigint,
           ${msToTimestamptz('$7')}, ${msToTimestamptz('$8')}, now(), now()
     WHERE ${NOT_ALREADY_PROCESSED}
    ON CONFLICT (host_ref, user_id, chat_id) DO UPDATE SET
      deleted_at = now(),
      host_epoch = EXCLUDED.host_epoch,
      version = EXCLUDED.version,
      rebuild_mark = s.rebuild_mark,
      updated_at = now()
    WHERE ${RULE_R}
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM existing) AS existed, EXISTS (SELECT 1 FROM written) AS written`

type EventWriteRow = { existed: boolean; written: boolean }

function classify(row: EventWriteRow): SessionCatalogIngestEventResult {
  if (row.written) return 'applied'
  return row.existed ? 'ignored_version' : 'ignored_processed'
}

async function writeEvent(
  db: DbTransactionClient,
  hostEpoch: string,
  lastAppliedVersion: number,
  event: ParsedCatalogEvent,
  title: EncryptedTitle | null
): Promise<SessionCatalogIngestEventResult> {
  const key = [
    event.hostRef,
    event.userId,
    event.chatId,
    hostEpoch,
    event.version,
    lastAppliedVersion,
  ]
  const result =
    event.kind === 'delete'
      ? await db.query(DELETE_EVENT_SQL, [...key, event.startedAtMs, event.lastActivityAtMs])
      : await db.query(UPSERT_EVENT_SQL, [
          ...key,
          title?.ciphertext ?? null,
          title?.nonce ?? null,
          title?.keyVersion ?? null,
          event.startedAtMs,
          event.lastActivityAtMs,
          event.turnCount,
          event.messageCount,
          event.state,
          event.activeTaskId,
          event.pendingApproval,
          event.pendingConnect?.mcpServerName ?? null,
          event.pendingConnect?.requestId ?? null,
        ])
  return classify(result.rows[0] as EventWriteRow)
}

export type EpochDecision = 'follow' | 'adopt' | 'stale'

/**
 * The same rule for a live batch and a rebuild `start`: within one dbId the
 * sequence only moves forward, and any other dbId is a new state.db.
 */
export function decideEpoch(
  host: Pick<SessionCatalogHostRow, 'current_db_id' | 'current_epoch_seq'>,
  epoch: Pick<ParsedIngestBatch, 'dbId' | 'epochSeqNumber'>
): EpochDecision {
  if (host.current_db_id === null || host.current_epoch_seq === null) return 'adopt'
  if (host.current_db_id !== epoch.dbId) return 'adopt'
  const current = Number(host.current_epoch_seq)
  if (epoch.epochSeqNumber === current) return 'follow'
  return epoch.epochSeqNumber > current ? 'adopt' : 'stale'
}

/**
 * Locks the Host row, the first lock of every catalog transaction (ingest
 * batches, rebuild registration, polls and phases). With `create` the row is
 * inserted first; without it a Host that never wrote anything has no row and
 * the result is null.
 */
export async function lockSessionCatalogHost(
  db: DbTransactionClient,
  hostRef: string,
  options: { create: boolean }
): Promise<SessionCatalogHostRow | null> {
  if (options.create) {
    await db.query(
      `INSERT INTO session_catalog_hosts (host_ref) VALUES ($1) ON CONFLICT (host_ref) DO NOTHING`,
      [hostRef]
    )
  }
  const result = await db.query(
    `SELECT current_db_id, current_epoch_seq::text, last_applied_version::text, needs_rebuild
       FROM session_catalog_hosts WHERE host_ref = $1 FOR UPDATE`,
    [hostRef]
  )
  return (result.rows[0] as SessionCatalogHostRow | undefined) ?? null
}

/** Adopting an epoch restarts its watermarks and asks for a rebuild. */
export async function adoptHostEpoch(
  db: DbTransactionClient,
  hostRef: string,
  epoch: Pick<ParsedIngestBatch, 'dbId' | 'epochSeq'>
): Promise<void> {
  await db.query(
    `UPDATE session_catalog_hosts
        SET current_db_id = $2, current_epoch_seq = $3::bigint,
            last_applied_version = 0, max_known_version = 0,
            needs_rebuild = true, updated_at = now()
      WHERE host_ref = $1`,
    [hostRef, epoch.dbId, epoch.epochSeq]
  )
}

/**
 * Applies one validated, host-bound batch in a single transaction. The
 * `FOR UPDATE` on the Host row serializes every batch and rebuild phase of the
 * Host across replicas, so the epoch decision and the watermark are read and
 * written without interleaving.
 */
export async function ingestSessionCatalogBatch(
  hostRef: string,
  batch: ParsedIngestBatch,
  deps: SessionCatalogIngestDeps = {}
): Promise<SessionCatalogIngestOutcome> {
  const titleCrypto = resolveTitleCrypto(deps)
  const titleWithheld = batch.events.map(
    event => event.kind === 'upsert' && event.title !== null && !titleCrypto.available
  )
  const titles = batch.events.map(event => {
    if (event.kind !== 'upsert' || event.title === null || !titleCrypto.available) return null
    return encryptTitle(titleCrypto, event, event.title)
  })

  const outcome = await withTransaction(async db => {
    const host = (await lockSessionCatalogHost(db, hostRef, { create: true }))!
    const decision = decideEpoch(host, batch)
    if (decision === 'stale') {
      return {
        kind: 'stale_epoch',
        currentEpochSeq: Number(host.current_epoch_seq),
      } satisfies SessionCatalogIngestOutcome
    }
    let lastAppliedVersion = Number(host.last_applied_version)
    if (decision === 'adopt') {
      await adoptHostEpoch(db, hostRef, batch)
      lastAppliedVersion = 0
    }

    const userIds = [...new Set(batch.events.map(event => event.userId))]
    const known = await db.query(`SELECT id::text AS id FROM users WHERE id = ANY($1::uuid[])`, [
      userIds,
    ])
    const knownUsers = new Set((known.rows as Array<{ id: string }>).map(row => row.id))

    const counts: Record<SessionCatalogIngestEventResult, number> = {
      applied: 0,
      ignored_version: 0,
      ignored_processed: 0,
      dropped: 0,
    }
    // Only a written row stores its title as absent: a dropped or ignored event
    // writes nothing, and a retried batch must not count its titles again.
    let titlesStoredAbsent = 0
    let pendingConnectsDropped = 0
    for (const [index, event] of batch.events.entries()) {
      if (!knownUsers.has(event.userId)) {
        counts.dropped += 1
        continue
      }
      const result = await writeEvent(
        db,
        batch.hostEpoch,
        lastAppliedVersion,
        event,
        titles[index] ?? null
      )
      counts[result] += 1
      if (result === 'applied' && titleWithheld[index]) titlesStoredAbsent += 1
      if (result === 'applied' && event.pendingConnectDropped !== null) pendingConnectsDropped += 1
    }

    const maxVersion = batch.events[batch.events.length - 1].version
    const watermark = await db.query(
      `UPDATE session_catalog_hosts
          SET last_applied_version = greatest(last_applied_version, $2::bigint),
              max_known_version = greatest(max_known_version, $2::bigint),
              updated_at = now()
        WHERE host_ref = $1
        RETURNING greatest(last_applied_version, max_known_version)::text AS reported`,
      [hostRef, maxVersion]
    )
    return {
      kind: 'processed',
      appliedThroughVersion: maxVersion,
      lastAppliedVersion: Number((watermark.rows[0] as { reported: string }).reported),
      epochAdopted: decision === 'adopt',
      counts,
      titlesStoredAbsent,
      pendingConnectsDropped,
    } satisfies SessionCatalogIngestOutcome
  }, deps.pool ?? corePool)

  if (outcome.kind === 'processed') {
    const log = deps.log ?? moduleLog
    for (const [result, count] of Object.entries(outcome.counts)) {
      if (count > 0) {
        sessionCatalogIngestEventsTotal.inc({ result }, count)
      }
    }
    if (outcome.counts.dropped > 0) {
      sessionCatalogIngestDroppedTotal.inc(
        { reason: 'unknown_user', path: 'live' },
        outcome.counts.dropped
      )
    }
    if (outcome.epochAdopted) {
      sessionCatalogEpochAdoptedTotal.inc()
      log.info({ hostRef, reason: 'epoch_adopted' }, 'session catalog adopted a Host epoch')
    }
    if (outcome.titlesStoredAbsent > 0) {
      sessionCatalogTitleUnavailableTotal.inc(outcome.titlesStoredAbsent)
      log.warn(
        { hostRef, reason: 'title_key_unavailable', count: outcome.titlesStoredAbsent },
        'session catalog stored titles as absent'
      )
    }
    if (outcome.pendingConnectsDropped > 0) {
      sessionCatalogPendingConnectDroppedTotal.inc(
        { path: 'ingest' },
        outcome.pendingConnectsDropped
      )
      log.warn(
        { hostRef, reason: 'pending_connect_invalid', count: outcome.pendingConnectsDropped },
        'session catalog stored pendingConnect as absent'
      )
    }
  }
  return outcome
}
