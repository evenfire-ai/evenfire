/**
 * Prepared statements for the SQLite ConversationStore.
 *
 * Prepared once at worker boot; every dispatcher op reuses the cached
 * statement objects (`better-sqlite3.Statement`). Reparsing the SQL on every
 * call would be ~30% overhead in the hot path.
 *
 * Statements live in a single object so the dispatcher can carry it through
 * the call graph without threading individual handles.
 */
import type { Database, Statement } from 'better-sqlite3'

export interface PreparedStatements {
  insertSession: Statement
  updateSessionState: Statement
  updateSessionDeniedTools: Statement
  clearSessionActiveTask: Statement
  selectProcessingSessions: Statement
  selectSessionMaxOrdinalTurn: Statement
  selectExpiredAwaitingApprovalSessions: Statement
  selectAwaitingApprovalSessions: Statement
  deleteUnrehydratablePendingApprovals: Statement
  deletePendingApprovalsBySession: Statement
  updateSessionCounters: Statement
  updateSessionSummaryAfterInsert: Statement
  recomputeSessionMessageSummary: Statement
  updateSessionPromptStableHash: Statement
  updateSessionModelSelections: Statement
  updateSessionApprovalMode: Statement
  selectSessionModelSelectionRevision: Statement
  setSessionTitleIfAbsent: Statement
  updateSessionTitle: Statement
  selectSessionBySessionKey: Statement
  selectSessionsByPrefix: Statement
  selectSessionSummariesByPrefix: Statement
  selectSessionTurnBounds: Statement
  selectMessagesBySessionNewestTurns: Statement
  selectMessagesBySessionTurnsBefore: Statement
  selectMessagesBySessionTurnsAfter: Statement

  insertMessage: Statement
  selectMessagesBySession: Statement
  deleteMessagesBySession: Statement

  insertPendingApproval: Statement
  deletePendingApproval: Statement
  selectPendingApprovalsAll: Statement
  selectPendingApprovalBySession: Statement

  sweepExpiredApprovals: Statement
  sweepEndedSessions: Statement

  ftsSearch: Statement
  ftsSearchByUser: Statement
  /** T3.1 — scoped to (userId [, channelType] [, since]) with hard JOIN on `s.id = m.session_id`. */
  ftsSearchMessages: Statement
  /** T3.1 — deletes up to `@limit` messages of sessions closed before the cutoff. */
  sweepClosedSessionMessages: Statement
  /** T3.1 — deletes up to `@limit` sessions closed before the cutoff. */
  sweepClosedSessionsEmpty: Statement

  /** Migration 020 — channel attachments & atomic session ending. */
  insertChannelAttachment: Statement
  selectChannelAttachmentByIdempotencyKey: Statement
  replaceChannelAttachmentByIdempotencyKey: Statement
  listActiveChannelAttachments: Statement
  getChannelAttachmentForOwner: Statement
  selectExpiredUnpinnedChannelAttachments: Statement
  deleteChannelAttachmentById: Statement
  listChannelAttachmentInventory: Statement
  selectSessionById: Statement
  endSessionAtomic: Statement

  integrityCheck: Statement

  /** Emission (same transaction as the change): one coalesced row per `rpc` session. */
  catalogUpsert: Statement
  /** Emission from a `DELETE … RETURNING` row of `sessions`. */
  catalogDelete: Statement
  /** Runs only after an emission that wrote a row, so other sessions never consume versions. */
  catalogBumpVersion: Statement
  selectPendingApprovalSessionId: Statement
  catalogMetaRead: Statement
  catalogOutboxBatch: Statement
  catalogOutboxAck: Statement
  catalogOutboxQuarantine: Statement
  catalogSnapshotPage: Statement
  catalogSetEpochSeq: Statement
}

/**
 * Which `sessions` rows feed the catalog: live desktop (`rpc`) sessions with an
 * owner and a chat. Channel and cron sessions never leave the host.
 *
 * An `ended` rpc row only exists in a state.db written before the end op
 * refused rpc sessions. The active-key index skips it, so its chat may hold a
 * live session too; publishing both would put two rows of one chat in the same
 * snapshot page, under one watermark, and control-api would keep whichever it
 * applied last.
 */
const CATALOG_SESSION_FILTER_SQL = `s.channel_type = 'rpc'
         AND s.user_id IS NOT NULL
         AND s.thread_id IS NOT NULL
         AND s.state != 'ended'`

/**
 * Post-commit projection of one `sessions` row (alias `s`) into the catalog
 * event fields, plus `sessionKey`. Built in SQL so the emission inside a write
 * transaction runs no JS that could throw and fail the host's persist queue.
 *
 * - Timestamps are REAL seconds in `sessions`; the wire wants integer ms.
 * - `pendingApproval` goes through `json()` because `json_object` renders a
 *   boolean expression as 0/1.
 * - The title is merged with `json_patch`, whose null value removes the key: a
 *   NULL or '' title must travel absent, since the contract rejects both a null
 *   and an empty title.
 * - '' in `active_task_id` travels as null for the same reason.
 * - `pendingConnect` comes from the FIRST pending approval of the session's
 *   active task, in the order the live session view presents it. A row of an
 *   older task is an orphan (a failed cancel write whose row delete failed too,
 *   followed by a later turn that moved the session on): no executor resumes it
 *   and the boot reaper prunes it, so the catalog must not point the desktop at
 *   it even though the cold list view still shows it until then.
 *   A later `connect_required` row behind an ordinary approval stays hidden
 *   until the first one resolves. The length bounds are the contract's, so an
 *   ordinary row never reaches the validator as invalid; no pattern is applied
 *   because an mcp-server name is not a strict k8s name (it may contain `__`).
 */
const CATALOG_UPSERT_PAYLOAD_SQL = `json_patch(
         json_object(
           'hostRef', s.channel_id,
           'userId', s.user_id,
           'chatId', s.thread_id,
           'sessionKey', s.session_key,
           'startedAt', CAST(round(s.started_at * 1000) AS INTEGER),
           'lastActivityAt', CAST(round(COALESCE(s.last_activity_at, s.started_at) * 1000) AS INTEGER),
           'turnCount', s.turn_count,
           'messageCount', s.message_count,
           'state', s.state,
           'activeTaskId', NULLIF(s.active_task_id, ''),
           'pendingApproval', json(CASE
             WHEN s.state = 'awaiting_approval'
              AND EXISTS (SELECT 1 FROM pending_approvals p WHERE p.session_id = s.id)
               THEN 'true'
             ELSE 'false'
           END),
           'pendingConnect', json((
             SELECT CASE
                      WHEN s.state = 'awaiting_approval'
                       AND p.reason = 'connect_required'
                       AND length(p.mcp_server_name) BETWEEN 1 AND 253
                       AND length(p.request_id) BETWEEN 1 AND 256
                        THEN json_object('mcpServerName', p.mcp_server_name, 'requestId', p.request_id)
                    END
               FROM pending_approvals p
              WHERE p.session_id = s.id
                AND p.task_id = s.active_task_id
              ORDER BY p.registered_at ASC, p.request_id ASC
              LIMIT 1
           ))
         ),
         json_object('title', NULLIF(s.title, ''))
       )`

/**
 * A re-emission replaces whatever the row held (an unsent upsert or a
 * quarantined one): the newest full projection wins, under a new version.
 */
const CATALOG_OUTBOX_ON_CONFLICT_SQL = `ON CONFLICT(session_id) DO UPDATE SET
        version = excluded.version,
        kind = excluded.kind,
        payload = excluded.payload,
        enqueued_at = excluded.enqueued_at,
        quarantined_at = NULL`

export function prepareStatements(db: Database): PreparedStatements {
  return {
    insertSession: db.prepare(`
      INSERT INTO sessions (
        id, session_key, source, user_id, team_id,
        channel_type, channel_id, thread_id,
        model, model_selections, system_prompt_stable_hash, parent_session_id,
        started_at, last_activity_at, turn_count, ended_at, end_reason,
        message_count, tool_call_count,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cache_tokens_reported,
        title, state, active_task_id, active_trace_context,
        approval_mode, linked_user_id
      ) VALUES (
        @id, @session_key, @source, @user_id, @team_id,
        @channel_type, @channel_id, @thread_id,
        @model, @model_selections, @system_prompt_stable_hash, @parent_session_id,
        @started_at, @last_activity_at, @turn_count, @ended_at, @end_reason,
        @message_count, @tool_call_count,
        @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens,
        @cache_tokens_reported,
        @title, @state, @active_task_id, @active_trace_context,
        @approval_mode, @linked_user_id
      )
      ON CONFLICT(id) DO UPDATE SET
        state = excluded.state,
        ended_at = excluded.ended_at,
        end_reason = excluded.end_reason
       WHERE sessions.state != 'ended'
    `),
    updateSessionState: db.prepare(`
      UPDATE sessions
         SET state = @state,
             active_task_id = COALESCE(@active_task_id, active_task_id),
             active_trace_context = CASE
               WHEN @clear_active_trace_context = 1 THEN NULL
               ELSE COALESCE(@active_trace_context, active_trace_context)
             END
       WHERE id = @id
         AND state != 'ended'
    `),
    updateSessionDeniedTools: db.prepare(`
      UPDATE sessions
         SET denied_tools = @denied_tools
       WHERE id = @id
    `),
    // D.1 — COALESCE above can SET or KEEP active_task_id but never CLEAR it
    // (a NULL param means "keep"). The dispatcher runs this dedicated clear
    // statement, inside the same transaction, when a caller explicitly passes
    // activeTaskId: null (turn complete/fail/cancel).
    clearSessionActiveTask: db.prepare(`
      UPDATE sessions
         SET active_task_id = NULL,
             active_trace_context = NULL
       WHERE id = @id
    `),
    // D.2 — processing reaper. Chunked so a DoS spam of processing sessions
    // can't block boot in one giant transaction (security P0-3).
    selectProcessingSessions: db.prepare(`
      SELECT id, session_key, active_task_id, user_id, channel_type, channel_id, thread_id
        FROM sessions
       WHERE state = 'processing'
       LIMIT @limit
    `),
    selectSessionMaxOrdinalTurn: db.prepare(`
      SELECT COALESCE(MAX(ordinal), -1) AS max_ordinal,
             MAX(turn_number)           AS max_turn
        FROM messages
       WHERE session_id = @session_id
    `),
    // D.8 (F7) — sessions stuck in 'awaiting_approval' whose approval can no
    // longer resolve: either every pending_approval row for the session has
    // expired (expires_at <= now), or the row is gone entirely (orphan, e.g. a
    // periodic sweep deleted it but left the session awaiting). The NOT EXISTS
    // "no LIVE approval" form is correct even with multiple approvals per
    // session (only reap when none is still live).
    selectExpiredAwaitingApprovalSessions: db.prepare(`
      SELECT id, session_key, active_task_id, user_id, channel_type, channel_id, thread_id
        FROM sessions s
       WHERE s.state = 'awaiting_approval'
         AND NOT EXISTS (
           SELECT 1 FROM pending_approvals pa
            WHERE pa.session_id = s.id AND pa.expires_at > @now_epoch_seconds
         )
       LIMIT @limit
    `),
    // Legacy explicit recovery query for operators that intentionally abandon
    // every awaiting approval. Normal boot reconstructs live executors and uses
    // the expired-only query above.
    selectAwaitingApprovalSessions: db.prepare(`
      SELECT id, session_key, active_task_id, user_id, channel_type, channel_id, thread_id
        FROM sessions s
       WHERE s.state = 'awaiting_approval'
       LIMIT @limit
    `),
    // A pending approval is rehydratable only while its parent session is still
    // awaiting that exact task. A failed cancel write whose row delete failed
    // too, followed by a later turn that moved the session on, leaves the row
    // behind; keeping that inverse orphan would make cold-start executor
    // reconstruction fail for up to the approval TTL.
    // `session_state` is read before the row goes: the catalog projection only
    // depends on pending rows while the session awaits, so only those sessions
    // need a re-emission.
    deleteUnrehydratablePendingApprovals: db.prepare(`
      DELETE FROM pending_approvals
       WHERE NOT EXISTS (
         SELECT 1
           FROM sessions s
          WHERE s.id = pending_approvals.session_id
            AND s.state = 'awaiting_approval'
            AND s.active_task_id = pending_approvals.task_id
       )
      RETURNING session_id,
                (SELECT s.state FROM sessions s WHERE s.id = pending_approvals.session_id)
                  AS session_state
    `),
    deletePendingApprovalsBySession: db.prepare(`
      DELETE FROM pending_approvals WHERE session_id = @session_id
    `),
    updateSessionPromptStableHash: db.prepare(`
      UPDATE sessions
         SET system_prompt_stable_hash = @system_prompt_stable_hash
       WHERE id = @id
    `),
    // R2 — overwrite the per-session `{ provider → model }` selection map. The
    // dispatcher passes the already-serialized JSON string; a full overwrite is
    // correct because ConversationManager owns the in-RAM map and re-serializes
    // it on every mutation.
    //
    // #654 — the same statement stamps the new revision, so map + revision are
    // one atomic write inside the dispatcher's transaction. Both values come
    // from the dispatcher, which is the only place that reads the previous
    // revision and decides whether the CAS may proceed.
    updateSessionModelSelections: db.prepare(`
      UPDATE sessions
         SET model_selections = @model_selections,
             model_selection_revision = @model_selection_revision
       WHERE id = @id
    `),
    updateSessionApprovalMode: db.prepare(`
      UPDATE sessions
         SET approval_mode = @approval_mode
       WHERE id = @id
    `),
    // #654 — the CAS base. Read INSIDE the same IMMEDIATE transaction that
    // writes, so a concurrent writer in another replica cannot slip between the
    // check and the update. `changes === 0` from the paired UPDATE is not enough
    // to classify the failure, hence the dedicated read.
    selectSessionModelSelectionRevision: db.prepare(`
      SELECT model_selection_revision, model_selections
        FROM sessions
       WHERE id = @id
    `),
    // Auto-title (spec 15) — write the derived title only if the column is still
    // empty. COALESCE keeps a rename set earlier and makes a retried turn 1
    // idempotent. A dedicated statement (NOT `updateSessionState`, which is
    // shared with `persistTurnFail` and would break on a missing @title param).
    setSessionTitleIfAbsent: db.prepare(`
      UPDATE sessions
         SET title = COALESCE(title, @title)
       WHERE id = @id
    `),
    // Spec 15 Fase B — unconditional overwrite of the user-set title (rename).
    // Independent of `setSessionTitleIfAbsent` (COALESCE, auto-title) and of
    // `updateSessionState` (shared with persistTurnFail; must not gain @title).
    updateSessionTitle: db.prepare(`
      UPDATE sessions
         SET title = @title
       WHERE id = @id
    `),
    updateSessionCounters: db.prepare(`
      UPDATE sessions
         SET message_count        = message_count      + @message_count_delta,
             tool_call_count      = tool_call_count    + @tool_call_count_delta,
             input_tokens         = input_tokens       + @input_tokens_delta,
             output_tokens        = output_tokens      + @output_tokens_delta,
             cache_read_tokens    = cache_read_tokens  + @cache_read_tokens_delta,
             cache_write_tokens   = cache_write_tokens + @cache_write_tokens_delta,
             cache_tokens_reported = cache_tokens_reported | @cache_reported
       WHERE id = @id
    `),
    updateSessionSummaryAfterInsert: db.prepare(`
      UPDATE sessions
         SET last_activity_at = CASE
               WHEN last_activity_at IS NULL OR last_activity_at < @timestamp
                 THEN @timestamp
               ELSE last_activity_at
             END,
             turn_count = turn_count + CASE
               WHEN @turn_number IS NOT NULL
                AND (
                 SELECT COUNT(*)
                   FROM messages
                  WHERE session_id = @id
                    AND turn_number = @turn_number
               ) = 1
                 THEN 1
               ELSE 0
             END,
             message_count = message_count + @visible_message_delta
       WHERE id = @id
    `),
    recomputeSessionMessageSummary: db.prepare(`
      UPDATE sessions
         SET last_activity_at = MAX(
               COALESCE(last_activity_at, started_at),
               started_at,
               COALESCE(
                 (SELECT MAX(timestamp) FROM messages WHERE session_id = @id),
                 started_at
               )
             ),
             turn_count = (
               SELECT COUNT(DISTINCT turn_number)
                 FROM messages
                WHERE session_id = @id
                  AND turn_number IS NOT NULL
             ),
             message_count = (
               SELECT COUNT(*)
                 FROM messages
                WHERE session_id = @id
                  AND (
                    role = 'user'
                    OR (role = 'assistant' AND tool_calls IS NULL)
                  )
             )
       WHERE id = @id
    `),
    selectSessionBySessionKey: db.prepare(`
      SELECT * FROM sessions WHERE session_key = ? AND state != 'ended'
    `),
    selectSessionsByPrefix: db.prepare(`
      SELECT * FROM sessions WHERE session_key LIKE ? AND state != 'ended' ORDER BY started_at DESC
    `),
    selectSessionSummariesByPrefix: db.prepare(`
      WITH scoped_sessions AS (
        SELECT *
         FROM sessions
         WHERE user_id = @user_id
           AND state != 'ended'
           AND session_key >= @prefix_start
           AND session_key < @prefix_end
           AND (
             (@agent_scoped = 1 AND length(session_key) > length(@prefix_start))
             OR
             (
               @agent_scoped = 0
               AND instr(substr(session_key, length(@prefix_start) + 1), ':') > 1
               AND instr(substr(session_key, length(@prefix_start) + 1), ':')
                 < length(substr(session_key, length(@prefix_start) + 1))
             )
           )
           AND (
             @cursor_updated_at IS NULL
             OR COALESCE(last_activity_at, started_at) < @cursor_updated_at
             OR (
               COALESCE(last_activity_at, started_at) = @cursor_updated_at
               AND session_key > @cursor_key
             )
           )
         ORDER BY COALESCE(last_activity_at, started_at) DESC, session_key ASC
         LIMIT @limit
      ),
      ranked_approvals AS (
        SELECT pa.session_id,
               pa.request_id,
               pa.tool_name,
               pa.reason,
               pa.mcp_server_name,
               pa.authorization_scope,
               ROW_NUMBER() OVER (
                 PARTITION BY pa.session_id
                 ORDER BY pa.registered_at ASC, pa.request_id ASC
               ) AS approval_rank
          FROM pending_approvals pa
          JOIN scoped_sessions s ON s.id = pa.session_id
      )
      SELECT s.*,
             COALESCE(s.last_activity_at, s.started_at) AS summary_last_activity_at,
             COALESCE(s.turn_count, 0) AS summary_turn_count,
             pa.request_id AS pending_request_id,
             pa.tool_name AS pending_tool_name,
             pa.reason AS pending_reason,
             pa.mcp_server_name AS pending_mcp_server_name,
             pa.authorization_scope AS pending_authorization_scope
        FROM scoped_sessions s
        LEFT JOIN ranked_approvals pa
          ON pa.session_id = s.id
         AND pa.approval_rank = 1
       ORDER BY summary_last_activity_at DESC, s.session_key ASC
    `),
    selectSessionTurnBounds: db.prepare(`
      SELECT (
               SELECT turn_number
                 FROM messages
                WHERE session_id = @session_id
                  AND turn_number IS NOT NULL
                ORDER BY turn_number ASC
                LIMIT 1
             ) AS first_turn_number,
             (
               SELECT turn_number
                 FROM messages
                WHERE session_id = @session_id
                  AND turn_number IS NOT NULL
                ORDER BY turn_number DESC
                LIMIT 1
             ) AS last_turn_number
    `),
    selectMessagesBySessionNewestTurns: db.prepare(`
      WITH selected_turns AS (
        SELECT turn_number
          FROM messages
         WHERE session_id = @session_id
           AND turn_number IS NOT NULL
         GROUP BY turn_number
         ORDER BY turn_number DESC
         LIMIT @limit
      )
      SELECT m.*
        FROM messages m
       WHERE m.session_id = @session_id
         AND m.turn_number >= (SELECT MIN(turn_number) FROM selected_turns)
         AND m.turn_number <= (SELECT MAX(turn_number) FROM selected_turns)
       ORDER BY m.turn_number ASC, m.ordinal ASC
    `),
    selectMessagesBySessionTurnsBefore: db.prepare(`
      WITH selected_turns AS (
        SELECT turn_number
          FROM messages
         WHERE session_id = @session_id
           AND turn_number IS NOT NULL
           AND turn_number < @before_turn
         GROUP BY turn_number
         ORDER BY turn_number DESC
         LIMIT @limit
      )
      SELECT m.*
        FROM messages m
       WHERE m.session_id = @session_id
         AND m.turn_number >= (SELECT MIN(turn_number) FROM selected_turns)
         AND m.turn_number <= (SELECT MAX(turn_number) FROM selected_turns)
       ORDER BY m.turn_number ASC, m.ordinal ASC
    `),
    selectMessagesBySessionTurnsAfter: db.prepare(`
      WITH selected_turns AS (
        SELECT turn_number
          FROM messages
         WHERE session_id = @session_id
           AND turn_number IS NOT NULL
           AND turn_number > @after_turn
         GROUP BY turn_number
         ORDER BY turn_number ASC
         LIMIT @limit
      )
      SELECT m.*
        FROM messages m
       WHERE m.session_id = @session_id
         AND m.turn_number >= (SELECT MIN(turn_number) FROM selected_turns)
         AND m.turn_number <= (SELECT MAX(turn_number) FROM selected_turns)
       ORDER BY m.turn_number ASC, m.ordinal ASC
    `),

    insertMessage: db.prepare(`
      INSERT INTO messages (
        session_id, ordinal, role, content, content_parts,
        tool_call_id, tool_calls, tool_name, timestamp,
        token_count, finish_reason, spillover_ref, is_error, turn_number,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
      ) VALUES (
        @session_id, @ordinal, @role, @content, @content_parts,
        @tool_call_id, @tool_calls, @tool_name, @timestamp,
        @token_count, @finish_reason, @spillover_ref, @is_error, @turn_number,
        @input_tokens, @output_tokens, @cache_read_tokens, @cache_write_tokens
      )
    `),
    selectMessagesBySession: db.prepare(`
      SELECT * FROM messages WHERE session_id = ? ORDER BY ordinal ASC
    `),
    deleteMessagesBySession: db.prepare(`
      DELETE FROM messages WHERE session_id = ?
    `),

    insertPendingApproval: db.prepare(`
      INSERT INTO pending_approvals (
        request_id, session_id, task_id, tool_name, tool_call_id,
        parameters, description, context_snapshot, completed_results,
        intent_summary, source_message, registered_at, expires_at, trace_context,
        reason, mcp_server_name, task_budget, authorization_scope
      ) VALUES (
        @request_id, @session_id, @task_id, @tool_name, @tool_call_id,
        @parameters, @description, @context_snapshot, @completed_results,
        @intent_summary, @source_message, @registered_at, @expires_at, @trace_context,
        @reason, @mcp_server_name, @task_budget, @authorization_scope
      )
      ON CONFLICT(request_id) DO UPDATE SET
        task_id = excluded.task_id,
        task_budget = excluded.task_budget,
        authorization_scope = excluded.authorization_scope,
        context_snapshot = excluded.context_snapshot,
        completed_results = excluded.completed_results,
        source_message = excluded.source_message,
        trace_context = excluded.trace_context,
        expires_at = excluded.expires_at
    `),
    deletePendingApproval: db.prepare(`
      DELETE FROM pending_approvals WHERE request_id = ?
    `),
    selectPendingApprovalsAll: db.prepare(`
      SELECT pa.*,
             s.session_key AS session_key,
             s.user_id AS session_user_id,
             s.channel_type AS session_channel_type,
             s.channel_id AS session_channel_id,
             s.thread_id AS session_thread_id
        FROM pending_approvals pa
        JOIN sessions s
          ON s.id = pa.session_id
         AND s.state = 'awaiting_approval'
         AND s.active_task_id = pa.task_id
       ORDER BY pa.registered_at ASC
    `),
    selectPendingApprovalBySession: db.prepare(`
      SELECT *
        FROM pending_approvals
       WHERE session_id = ?
       ORDER BY registered_at ASC, request_id ASC
       LIMIT 1
    `),

    // Both sweeps return what the catalog emission needs (see `catalogDelete`).
    sweepExpiredApprovals: db.prepare(`
      DELETE FROM pending_approvals WHERE expires_at < ?
      RETURNING session_id
    `),
    sweepEndedSessions: db.prepare(`
      DELETE FROM sessions
       WHERE ended_at IS NOT NULL
         AND ended_at < ?
      RETURNING id, channel_type, channel_id, user_id, thread_id, session_key,
                started_at, last_activity_at, state
    `),

    ftsSearch: db.prepare(`
      SELECT m.session_id AS session_id,
             m.id AS message_id,
             m.timestamp AS timestamp,
             snippet(messages_fts, 0, '«', '»', '…', 8) AS snippet
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.rowid
       WHERE messages_fts MATCH @query
       ORDER BY rank
       LIMIT @limit
    `),
    ftsSearchByUser: db.prepare(`
      SELECT m.session_id AS session_id,
             m.id AS message_id,
             m.timestamp AS timestamp,
             snippet(messages_fts, 0, '«', '»', '…', 8) AS snippet
        FROM messages_fts
        JOIN messages m ON m.id = messages_fts.rowid
        JOIN sessions s ON s.id = m.session_id
       WHERE messages_fts MATCH @query
         AND s.user_id = @user_id
         AND (@linked_user_id IS NULL OR s.linked_user_id IS NULL OR s.linked_user_id = @linked_user_id)
       ORDER BY rank
       LIMIT @limit
    `),
    // T3.1 — session search. `s.id = m.session_id` per P0-003 (T2.1 keyed
    // sessions on `id`, not `session_id`). Optional channel + since filters
    // use the binding-IS-NULL trick so a single statement covers all four
    // combinations without dynamic SQL.
    ftsSearchMessages: db.prepare(`
      SELECT
        snippet(messages_fts, 0, '<mark>', '</mark>', '…', 32) AS snippet,
        m.session_id                                            AS session_id,
        m.timestamp                                             AS timestamp,
        s.channel_type                                          AS channel,
        m.role                                                  AS role
      FROM messages_fts
      JOIN messages m ON m.id = messages_fts.rowid
      JOIN sessions s ON s.id = m.session_id
      WHERE messages_fts MATCH @query
        AND s.user_id = @user_id
        AND (@channel_type IS NULL OR s.channel_type = @channel_type)
        AND (@since IS NULL OR m.timestamp >= @since)
        AND (@linked_user_id IS NULL OR s.linked_user_id IS NULL OR s.linked_user_id = @linked_user_id)
      ORDER BY rank
      LIMIT @limit
    `),
    // T3.1 — retention sweep. Only touches sessions that are properly closed
    // (`end_reason IS NOT NULL`) AND aged past the cutoff. In-flight sessions
    // never get pruned, regardless of `started_at`. Each statement deletes at
    // most `@limit` rows so one worker operation stays bounded however large
    // the backlog is: messages go first (FTS triggers update the index), and
    // the sessions are deleted once they have no messages left, so their
    // cascade only reaches `pending_approvals`.
    sweepClosedSessionMessages: db.prepare(`
      DELETE FROM messages
       WHERE id IN (
         SELECT m.id FROM messages m
           JOIN sessions s ON s.id = m.session_id
          WHERE s.end_reason IS NOT NULL
            AND s.ended_at IS NOT NULL
            AND s.ended_at < @cutoff
          LIMIT @limit)
    `),
    sweepClosedSessionsEmpty: db.prepare(`
      DELETE FROM sessions
       WHERE id IN (
         SELECT id FROM sessions
          WHERE end_reason IS NOT NULL
            AND ended_at IS NOT NULL
            AND ended_at < @cutoff
          LIMIT @limit)
      RETURNING id, channel_type, channel_id, user_id, thread_id, session_key,
                started_at, last_activity_at, state
    `),
    insertChannelAttachment: db.prepare(`
      INSERT INTO conversation_attachments (
        attachment_id, session_key, linked_user_id,
        provider_event_id, provider_attachment_id,
        storage_rel_path, sha256, byte_length, file_reference_json,
        width, height, visual_valid,
        created_at, expires_at, status
      ) VALUES (
        @attachment_id, @session_key, @linked_user_id,
        @provider_event_id, @provider_attachment_id,
        @storage_rel_path, @sha256, @byte_length, @file_reference_json,
        @width, @height, @visual_valid,
        @created_at, @expires_at, @status
      )
    `),
    selectChannelAttachmentByIdempotencyKey: db.prepare(`
      SELECT *
        FROM conversation_attachments
       WHERE session_key = @session_key
         AND linked_user_id = @linked_user_id
         AND provider_event_id = @provider_event_id
         AND provider_attachment_id = @provider_attachment_id
    `),
    replaceChannelAttachmentByIdempotencyKey: db.prepare(`
      UPDATE conversation_attachments
         SET attachment_id = @attachment_id,
             storage_rel_path = @storage_rel_path,
             sha256 = @sha256,
             byte_length = @byte_length,
             file_reference_json = @file_reference_json,
             width = @width,
             height = @height,
             visual_valid = @visual_valid,
             created_at = @created_at,
             expires_at = @expires_at,
             status = @status
       WHERE session_key = @session_key
         AND linked_user_id = @linked_user_id
         AND provider_event_id = @provider_event_id
         AND provider_attachment_id = @provider_attachment_id
    `),
    // X113: in the three pin statements below, `s.state != 'ended'` in the
    // direct sessions subquery is implied by the IN list but lets SQLite use the
    // partial index idx_sessions_active_session_key instead of scanning sessions.
    // X402: listActiveChannelAttachments returns only the newest @limit rows,
    // newest first; hydrateActiveChannelAttachments restores ascending order.
    listActiveChannelAttachments: db.prepare(`
      SELECT ca.*
        FROM conversation_attachments ca
       WHERE ca.session_key = @session_key
         AND ca.linked_user_id = @linked_user_id
         AND ca.status = 'ready'
         AND (
           @now_epoch <= ca.expires_at
           OR EXISTS (
             SELECT 1
               FROM sessions s
              WHERE s.session_key = ca.session_key
                AND s.state != 'ended'
                AND s.state IN ('processing', 'awaiting_approval')
           )
           OR EXISTS (
             SELECT 1
               FROM pending_approvals pa
               JOIN sessions s ON s.id = pa.session_id
              WHERE s.session_key = ca.session_key
                AND s.state != 'ended'
           )
         )
       ORDER BY ca.created_at DESC, ca.attachment_id DESC
       LIMIT @limit
    `),
    getChannelAttachmentForOwner: db.prepare(`
      SELECT ca.*
        FROM conversation_attachments ca
       WHERE ca.attachment_id = @attachment_id
         AND ca.session_key = @session_key
         AND ca.linked_user_id = @linked_user_id
         AND ca.status = 'ready'
         AND (
           @now_epoch <= ca.expires_at
           OR EXISTS (
             SELECT 1
               FROM sessions s
              WHERE s.session_key = ca.session_key
                AND s.state != 'ended'
                AND s.state IN ('processing', 'awaiting_approval')
           )
           OR EXISTS (
             SELECT 1
               FROM pending_approvals pa
               JOIN sessions s ON s.id = pa.session_id
              WHERE s.session_key = ca.session_key
                AND s.state != 'ended'
           )
         )
       LIMIT 1
    `),
    selectExpiredUnpinnedChannelAttachments: db.prepare(`
      SELECT ca.attachment_id, ca.storage_rel_path
        FROM conversation_attachments ca
       WHERE (
           (ca.status IN ('ready', 'expired') AND ca.expires_at < @now_epoch)
           OR ca.status = 'deleted'
         )
         AND NOT EXISTS (
           SELECT 1
             FROM sessions s
            WHERE s.session_key = ca.session_key
              AND s.state != 'ended'
              AND s.state IN ('processing', 'awaiting_approval')
         )
         AND NOT EXISTS (
           SELECT 1
             FROM pending_approvals pa
             JOIN sessions s ON s.id = pa.session_id
            WHERE s.session_key = ca.session_key
              AND s.state != 'ended'
         )
       ORDER BY ca.expires_at ASC
       LIMIT @limit
    `),
    deleteChannelAttachmentById: db.prepare(`
      DELETE FROM conversation_attachments WHERE attachment_id = ?
    `),
    // X703: every row, with no expiry or status filter. A row keeps its blob
    // until the sweep deletes the row, so the store's boot inventory counts
    // every row whose blob is on disk.
    listChannelAttachmentInventory: db.prepare(`
      SELECT storage_rel_path, linked_user_id, byte_length
       FROM conversation_attachments
    `),
    selectSessionById: db.prepare(`
      SELECT * FROM sessions WHERE id = ?
    `),
    endSessionAtomic: db.prepare(`
      UPDATE sessions
         SET state = 'ended',
             ended_at = @ended_at,
             end_reason = @end_reason,
             active_task_id = NULL,
             active_trace_context = NULL
       WHERE id = @id
    `),
    integrityCheck: db.prepare(`PRAGMA integrity_check`),

    // The version is read inside the INSERT so the emission and the version it
    // takes are one statement; `catalogBumpVersion` then moves the counter.
    catalogUpsert: db.prepare(`
      INSERT INTO session_catalog_outbox
        (session_id, version, kind, payload, enqueued_at, quarantined_at)
      SELECT s.id, m.next_version, 'upsert', ${CATALOG_UPSERT_PAYLOAD_SQL},
             unixepoch('subsec'), NULL
        FROM sessions s, catalog_meta m
       WHERE m.id = 1
         AND s.id = @id
         AND ${CATALOG_SESSION_FILTER_SQL}
      ${CATALOG_OUTBOX_ON_CONFLICT_SQL}
    `),
    // The session row is already gone, so the projection comes from the
    // RETURNING values. A tombstone needs both timestamps (NOT NULL downstream).
    // An ended row was never published (CATALOG_SESSION_FILTER_SQL), and its
    // tombstone, keyed by user and chat downstream, could only delete the live
    // session of the same chat: it writes nothing.
    // Today no production path reaches an insert here: the sweeps only remove
    // ended rows, and an rpc session refuses to end. It stays on purpose. If a
    // later change lets a sweep remove a live, published rpc session (for
    // example by stamping ended_at on it again), this emits its tombstone and
    // the catalog drops it; without it the row would stay listed until the
    // next rebuild.
    catalogDelete: db.prepare(`
      INSERT INTO session_catalog_outbox
        (session_id, version, kind, payload, enqueued_at, quarantined_at)
      SELECT @id, m.next_version, 'delete',
             json_object(
               'hostRef', @channel_id,
               'userId', @user_id,
               'chatId', @thread_id,
               'sessionKey', @session_key,
               'startedAt', CAST(round(@started_at * 1000) AS INTEGER),
               'lastActivityAt', CAST(round(COALESCE(@last_activity_at, @started_at) * 1000) AS INTEGER)
             ),
             unixepoch('subsec'), NULL
        FROM catalog_meta m
       WHERE m.id = 1
         AND @channel_type = 'rpc'
         AND @user_id IS NOT NULL
         AND @thread_id IS NOT NULL
         AND @state != 'ended'
      ${CATALOG_OUTBOX_ON_CONFLICT_SQL}
    `),
    catalogBumpVersion: db.prepare(`
      UPDATE catalog_meta SET next_version = next_version + 1 WHERE id = 1
    `),
    selectPendingApprovalSessionId: db.prepare(`
      SELECT session_id FROM pending_approvals WHERE request_id = ?
    `),
    catalogMetaRead: db.prepare(`
      SELECT db_id, epoch_seq, next_version,
             (SELECT COUNT(*) FROM session_catalog_outbox WHERE quarantined_at IS NULL) AS pending,
             (SELECT COUNT(*) FROM session_catalog_outbox WHERE quarantined_at IS NOT NULL) AS quarantined
        FROM catalog_meta
       WHERE id = 1
    `),
    catalogOutboxBatch: db.prepare(`
      SELECT session_id, version, kind, payload
        FROM session_catalog_outbox
       WHERE quarantined_at IS NULL
       ORDER BY version ASC
       LIMIT @limit
    `),
    // Conditional on the version sent: a row overwritten while the POST was in
    // flight carries a higher version and survives.
    catalogOutboxAck: db.prepare(`
      DELETE FROM session_catalog_outbox
       WHERE session_id = @session_id
         AND version <= @version
    `),
    catalogOutboxQuarantine: db.prepare(`
      UPDATE session_catalog_outbox
         SET quarantined_at = unixepoch('subsec')
       WHERE session_id = @session_id
         AND version = @version
         AND quarantined_at IS NULL
    `),
    // Reads sessions and pending_approvals only, never messages.
    catalogSnapshotPage: db.prepare(`
      SELECT s.id AS session_id, ${CATALOG_UPSERT_PAYLOAD_SQL} AS payload
        FROM sessions s
       WHERE ${CATALOG_SESSION_FILTER_SQL}
         AND (@after_session_id IS NULL OR s.id > @after_session_id)
       ORDER BY s.id
       LIMIT @limit
    `),
    catalogSetEpochSeq: db.prepare(`
      UPDATE catalog_meta SET epoch_seq = @epoch_seq WHERE id = 1
    `),
  }
}
