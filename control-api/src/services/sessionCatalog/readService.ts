import type { Pool } from 'pg'
import {
  type HiddenItemV1,
  type SessionCatalogDbRow,
  type SessionCatalogPageV1,
  buildSessionCatalogPage,
  decodeSessionCatalogCursor,
} from '@clerum/session-catalog-contract'
import { pool as corePool, withTransaction } from '../../db.js'
import { type Logger, rootLogger } from '../../observability/logger.js'
import { sessionCatalogTitleUnreadableTotal } from '../../observability/metrics.js'
import { msToTimestamptz, resolveTitleCrypto } from './ingestService.js'
import {
  type SessionCatalogTitleCryptoConfig,
  type TitleUnreadableReason,
  readTitle,
} from './titleCrypto.js'

const moduleLog = rootLogger.child({ module: 'session-catalog' })

type Queryable = Pick<Pool, 'query'>

export type SessionCatalogReadDeps = {
  pool?: Pool
  titleCrypto?: SessionCatalogTitleCryptoConfig
  /** The request's logger, so these lines keep its correlationId. */
  log?: Logger
}

export type SessionCatalogListRequest = {
  userId: string
  /** The session's team; only a canonical UUID can name a team. */
  teamId: string | null
  agent: string | null
  limit: number
  cursor: string | null
}

export type SessionCatalogListOutcome =
  | { kind: 'page'; page: SessionCatalogPageV1 }
  | { kind: 'invalid_cursor' }

// `allowed` is the set of Hosts the desktop lists for the user today: while
// the account is active, the user's own grants plus the grants of the
// session's team while the membership is active. A retired account keeps no
// grant through either branch, as in the broker's Host access check. It is
// recomputed for every page, so a revoked grant drops its rows from the next
// page on.
// Milliseconds are read with floor from the exact numeric epoch: the stored
// value is already truncated to ms, and the cursor carries that integer.
const LIST_SQL = `
  WITH allowed AS (
    SELECT ua.agent_name FROM user_agents ua JOIN users u ON u.id = ua.user_id
     WHERE ua.user_id = $1::uuid AND u.lifecycle_state = 'active'
    UNION
    SELECT ta.agent_name FROM team_agents ta
      JOIN team_members tm ON tm.team_id = ta.team_id AND tm.user_id = $1::uuid AND tm.status = 'active'
      JOIN users u ON u.id = tm.user_id AND u.lifecycle_state = 'active'
     WHERE $2::uuid IS NOT NULL AND ta.team_id = $2::uuid)
  SELECT s.host_ref, s.chat_id, s.title_ct, s.title_nonce, s.title_key_version,
         floor(EXTRACT(EPOCH FROM s.last_activity_at) * 1000)::bigint::text AS last_activity_ms,
         s.turn_count, s.message_count, s.state, s.active_task_id, s.pending_approval,
         s.pending_connect_server, s.pending_connect_request_id
    FROM session_catalog s
   WHERE s.user_id = $1::uuid AND s.deleted_at IS NULL
     AND s.host_ref IN (SELECT agent_name FROM allowed)
     AND ($3::text IS NULL OR s.host_ref = $3::text)
     AND NOT EXISTS (SELECT 1 FROM session_catalog_hidden h
                      WHERE h.user_id = s.user_id AND h.host_ref = s.host_ref AND h.chat_id = s.chat_id)
     AND ($5::bigint IS NULL
          OR s.last_activity_at < ${msToTimestamptz('$5')}
          OR (s.last_activity_at = ${msToTimestamptz('$5')}
              AND (s.host_ref > $6::text OR (s.host_ref = $6::text AND s.chat_id > $7::text))))
   ORDER BY s.last_activity_at DESC, s.host_ref ASC, s.chat_id ASC
   LIMIT $4::int`

type ListRow = {
  host_ref: string
  chat_id: string
  title_ct: Buffer | null
  title_nonce: Buffer | null
  title_key_version: string | null
  last_activity_ms: string
  turn_count: number
  message_count: number
  state: string | null
  active_task_id: string | null
  pending_approval: boolean
  pending_connect_server: string | null
  pending_connect_request_id: string | null
}

/**
 * One page of the user's session catalog (C7): a single query, no Kubernetes.
 * The item and cursor encoding belong to the contract package, so the desktop
 * fixtures and this response come from the same producer.
 */
export async function listSessionCatalogPage(
  request: SessionCatalogListRequest,
  deps: SessionCatalogReadDeps = {}
): Promise<SessionCatalogListOutcome> {
  const query = { userId: request.userId, teamId: request.teamId, agent: request.agent }
  let position: { t: number; h: string; c: string } | null = null
  if (request.cursor !== null) {
    const decoded = decodeSessionCatalogCursor(request.cursor, query)
    if (!decoded.ok) return { kind: 'invalid_cursor' }
    position = { t: decoded.t, h: decoded.h, c: decoded.c }
  }
  const db = deps.pool ?? corePool
  const titleCrypto = resolveTitleCrypto(deps)
  const result = await db.query<ListRow>(LIST_SQL, [
    request.userId,
    request.teamId,
    request.agent,
    request.limit + 1,
    position === null ? null : String(position.t),
    position?.h ?? null,
    position?.c ?? null,
  ])
  const unreadable = new Map<TitleUnreadableReason, number>()
  const rows: SessionCatalogDbRow[] = result.rows.map((row, index) => {
    const read = readTitle(
      titleCrypto,
      { hostRef: row.host_ref, userId: request.userId, chatId: row.chat_id },
      { ciphertext: row.title_ct, nonce: row.title_nonce, keyVersion: row.title_key_version }
    )
    // The extra row only tells whether a next page exists; it is not served.
    if (read.unreadable !== null && index < request.limit) {
      unreadable.set(read.unreadable, (unreadable.get(read.unreadable) ?? 0) + 1)
    }
    return projectRow(row, read.title)
  })
  if (unreadable.size > 0) reportUnreadableTitles(unreadable, deps.log ?? moduleLog)
  return { kind: 'page', page: buildSessionCatalogPage(rows, { ...query, limit: request.limit }) }
}

// A rotated or regenerated key makes every stored title unreadable at once,
// which the catalog serves as "no title" without failing: this is the only
// signal of it. Counts only, never an identity of the rows.
function reportUnreadableTitles(counts: Map<TitleUnreadableReason, number>, log: Logger): void {
  for (const reason of counts.keys()) sessionCatalogTitleUnreadableTotal.inc({ reason })
  log.warn(
    { event: 'session_catalog_title_unreadable', counts: Object.fromEntries(counts) },
    'session catalog titles unreadable under the current title key'
  )
}

function projectRow(row: ListRow, title: string | null): SessionCatalogDbRow {
  return {
    hostRef: row.host_ref,
    chatId: row.chat_id,
    title,
    lastActivityAt: Number(row.last_activity_ms),
    turnCount: row.turn_count,
    messageCount: row.message_count,
    state: row.state,
    activeTaskId: row.active_task_id,
    pendingApproval: row.pending_approval,
    pendingConnect:
      row.pending_connect_server === null
        ? null
        : { mcpServerName: row.pending_connect_server, requestId: row.pending_connect_request_id! },
  }
}

/**
 * Hidden sessions a user may keep. Hiding has no grant check and rows are
 * never removed (only with the user), so without a cap one session could
 * grow its own rows without bound. 10 000 is far above what the desktop
 * migrates and hides; an item past it is rejected, not silently dropped.
 */
export const MAX_HIDDEN_SESSIONS_PER_USER = 10_000

export type HideOutcome = {
  /** Items that are hidden after the call: new, already hidden, or repeated. */
  hidden: number
  /** Indexes into `items` that did not fit under the cap, in order. */
  overLimit: number[]
}

/**
 * Hides sessions for the user (C8). There is no grant check: the desktop also
 * hides sessions of agents it no longer has, and hiding never reveals data.
 *
 * Items fit in order until the user's hidden rows reach the cap. A key that
 * is already hidden, or repeats an earlier item, takes no room, so a retried
 * batch answers the same. The count and the insert run under one lock per
 * user, so concurrent batches of a user cannot both use the last free rows.
 */
export async function hideSessionCatalogItems(
  userId: string,
  items: readonly HiddenItemV1[],
  deps: Pick<SessionCatalogReadDeps, 'pool'> = {}
): Promise<HideOutcome> {
  if (items.length === 0) return { hidden: 0, overLimit: [] }
  return withTransaction(async db => {
    await db.query(
      `SELECT pg_advisory_xact_lock(hashtext('session-catalog-hidden:' || $1)::bigint)`,
      [userId]
    )
    const keyOf = (item: HiddenItemV1) => JSON.stringify([item.agent, item.chatId])
    const unique = new Map<string, HiddenItemV1>()
    for (const item of items) if (!unique.has(keyOf(item))) unique.set(keyOf(item), item)
    const candidates = [...unique.values()]
    const existing = await db.query(
      `SELECT h.host_ref, h.chat_id
         FROM session_catalog_hidden h
         JOIN unnest($2::text[], $3::text[]) AS item(host_ref, chat_id)
           ON h.host_ref = item.host_ref AND h.chat_id = item.chat_id
        WHERE h.user_id = $1::uuid`,
      [userId, candidates.map(c => c.agent), candidates.map(c => c.chatId)]
    )
    const alreadyHidden = new Set(
      (existing.rows as Array<{ host_ref: string; chat_id: string }>).map(row =>
        keyOf({ agent: row.host_ref, chatId: row.chat_id })
      )
    )
    const counted = await db.query(
      `SELECT count(*)::int AS n FROM session_catalog_hidden WHERE user_id = $1::uuid`,
      [userId]
    )
    let room = MAX_HIDDEN_SESSIONS_PER_USER - Number((counted.rows[0] as { n: number }).n)
    const fits = new Set<string>(alreadyHidden)
    const toInsert: HiddenItemV1[] = []
    for (const candidate of candidates) {
      const key = keyOf(candidate)
      if (fits.has(key) || room <= 0) continue
      fits.add(key)
      toInsert.push(candidate)
      room -= 1
    }
    if (toInsert.length > 0) {
      await db.query(
        `INSERT INTO session_catalog_hidden (user_id, host_ref, chat_id)
         SELECT $1::uuid, item.host_ref, item.chat_id
           FROM unnest($2::text[], $3::text[]) AS item(host_ref, chat_id)
         ON CONFLICT DO NOTHING`,
        [userId, toInsert.map(i => i.agent), toInsert.map(i => i.chatId)]
      )
    }
    const overLimit: number[] = []
    items.forEach((item, index) => {
      if (!fits.has(keyOf(item))) overLimit.push(index)
    })
    return { hidden: items.length - overLimit.length, overLimit }
  }, deps.pool ?? corePool)
}

/** Hosts whose catalog may still hold rows of a lost epoch (C4 gauge). */
export async function countHostsNeedingRebuild(db: Queryable = corePool): Promise<number> {
  const result = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM session_catalog_hosts WHERE needs_rebuild`
  )
  return Number(result.rows[0]?.n ?? 0)
}
