/**
 * Issue #1640 R1-M11, X113: the three direct pin subqueries on `sessions`
 * carry `s.state != 'ended'`, so SQLite can use the partial index
 * `idx_sessions_active_session_key` (migration 020) instead of scanning
 * `sessions` once per attachment row.
 *
 * - S122 (R160-R162): `EXPLAIN QUERY PLAN` of each statement searches alias `s`
 *   through the partial index and never scans it.
 * - S123 (R163): on a table of session states × attachment expiry, each
 *   statement returns the same rows as its text before X113, kept below as
 *   literals.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { runMigrations } from '../migrate'
import { prepareStatements } from '../statements'
import { createDispatcher, dispatch } from '../worker/dispatcher'
import type { SessionRow } from '../worker/protocol'

const USER = 'u-pin-plan'
const LINKED = 'linked-pin-plan'
const NOW = 1_800_000_000
const LIVE = NOW + 3600
const EXPIRED = NOW - 3600

/** The three statements as they were before X113 (base `2270622a3`). */
const BEFORE_X113 = {
  listActiveChannelAttachments: `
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
       ORDER BY ca.created_at ASC, ca.attachment_id ASC
    `,
  getChannelAttachmentForOwner: `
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
    `,
  selectExpiredUnpinnedChannelAttachments: `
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
    `,
} as const

type StatementName = keyof typeof BEFORE_X113
const STATEMENT_NAMES = Object.keys(BEFORE_X113) as StatementName[]

function sessionRow(id: string, sessionKey: string): SessionRow {
  return {
    id,
    session_key: sessionKey,
    source: 'telegram',
    user_id: USER,
    team_id: null,
    channel_type: 'telegram',
    channel_id: sessionKey,
    thread_id: null,
    model: null,
    model_selections: null,
    system_prompt_stable_hash: null,
    parent_session_id: null,
    started_at: NOW - 7200,
    last_activity_at: NOW - 7200,
    turn_count: 1,
    ended_at: null,
    end_reason: null,
    message_count: 1,
    tool_call_count: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cache_tokens_reported: 0,
    title: null,
    state: 'idle',
    active_task_id: null,
    active_trace_context: null,
    approval_mode: 'manual',
    linked_user_id: LINKED,
  }
}

/**
 * One session key per case. `states` lists the session rows written under the
 * key in order; at most one is not ended (the partial unique index).
 */
const CASES: Array<{
  key: string
  states: Array<'idle' | 'processing' | 'awaiting_approval' | 'ended'>
  pendingApproval?: boolean
}> = [
  { key: 'k-none', states: [] },
  { key: 'k-idle', states: ['idle'] },
  { key: 'k-processing', states: ['processing'] },
  { key: 'k-awaiting', states: ['awaiting_approval'], pendingApproval: true },
  { key: 'k-ended', states: ['ended'] },
  { key: 'k-ended-with-approval', states: ['ended'], pendingApproval: true },
  { key: 'k-ended-then-processing', states: ['ended', 'processing'] },
  { key: 'k-idle-with-approval', states: ['idle'], pendingApproval: true },
]

async function seed(db: Database.Database): Promise<void> {
  const deps = createDispatcher(db)
  let n = 0
  for (const c of CASES) {
    let lastId: string | undefined
    for (const state of c.states) {
      const id = `sess-${c.key}-${n++}`
      await dispatch({ kind: 'insert_session', payload: sessionRow(id, c.key) }, deps)
      db.prepare('UPDATE sessions SET state = ? WHERE id = ?').run(state, id)
      lastId = id
    }
    if (c.pendingApproval && lastId) {
      db.prepare(
        `INSERT INTO pending_approvals (request_id, session_id, task_id, tool_name, tool_call_id,
           parameters, description, context_snapshot, registered_at, expires_at)
         VALUES (?, ?, 'task', 'shell_exec', 'tc', '{}', 'probe', '[]', ?, ?)`
      ).run(`req-${c.key}`, lastId, NOW - 60, NOW + 600)
    }
    const insert = db.prepare(
      `INSERT INTO conversation_attachments (attachment_id, session_key, linked_user_id,
         provider_event_id, provider_attachment_id, storage_rel_path, sha256, byte_length,
         file_reference_json, visual_valid, created_at, expires_at, status)
       VALUES (@id, @key, @linked, @id, @id, @path, 'sha', 1, '{}', 0, @created, @expires, @status)`
    )
    const rows: Array<[string, number, 'ready' | 'expired' | 'deleted']> = [
      ['live', LIVE, 'ready'],
      ['expired', EXPIRED, 'ready'],
      ['marked-expired', EXPIRED, 'expired'],
      ['deleted', LIVE, 'deleted'],
    ]
    rows.forEach(([suffix, expires, status], index) => {
      const id = `att-${c.key}-${suffix}`
      insert.run({
        id,
        key: c.key,
        linked: LINKED,
        path: `${id}.bin`,
        created: NOW - 600 + index,
        expires,
        status,
      })
    })
  }
}

function planDetails(db: Database.Database, sql: string): string[] {
  return (
    db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({
      session_key: 'k-processing',
      linked_user_id: LINKED,
      attachment_id: 'att-k-processing-live',
      now_epoch: NOW,
      limit: 1000,
    }) as Array<{ detail: string }>
  ).map(row => row.detail)
}

describe('pin subqueries use the active session-key index (S122, S123)', () => {
  let db: Database.Database

  beforeEach(async () => {
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    await seed(db)
    db.exec('ANALYZE')
  })

  afterEach(() => {
    db.close()
  })

  it.each(STATEMENT_NAMES)('S122: %s searches alias s through the partial index', name => {
    const statements = prepareStatements(db)
    const details = planDetails(db, statements[name].source)
    const aliasS = details.filter(detail => /\bs\b/.test(detail))
    // Witness: the plan has rows for alias `s`.
    expect(aliasS.length).toBeGreaterThan(0)
    expect(details.some(detail => /^SCAN s\b/.test(detail))).toBe(false)
    expect(
      details.some(detail => /^SEARCH s USING INDEX idx_sessions_active_session_key\b/.test(detail))
    ).toBe(true)
  })

  it.each(STATEMENT_NAMES)('S123: %s returns the same rows as before X113', name => {
    const statements = prepareStatements(db)
    const ids = (sql: string, params: Record<string, unknown>): string[] =>
      (db.prepare(sql).all(params) as Array<{ attachment_id: string }>)
        .map(row => row.attachment_id)
        .sort()
    const parameterSets: Array<Record<string, unknown>> =
      name === 'selectExpiredUnpinnedChannelAttachments'
        ? [{ now_epoch: NOW, limit: 1000 }]
        : CASES.flatMap(c =>
            ['live', 'expired', 'marked-expired', 'deleted'].map(suffix => ({
              session_key: c.key,
              linked_user_id: LINKED,
              attachment_id: `att-${c.key}-${suffix}`,
              now_epoch: NOW,
              limit: 1000,
            }))
          )
    let nonEmpty = 0
    for (const params of parameterSets) {
      const before = ids(BEFORE_X113[name], params)
      const after = ids(statements[name].source, params)
      expect(after).toEqual(before)
      if (after.length > 0) nonEmpty += 1
    }
    // Witness: the comparison ran over non-empty result sets.
    expect(nonEmpty).toBeGreaterThan(0)
  })
})
