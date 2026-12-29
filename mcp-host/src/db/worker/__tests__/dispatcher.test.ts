import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { reconstructPendingApproval } from '../../../core/conversation/persistence/reconstruct'
import { runMigrations } from '../../migrate'
import { applyPragmas } from '../../pragmas'
import { prepareStatements } from '../../statements'
import { createDispatcher, dispatch } from '../dispatcher'
import type {
  MessageRow,
  PendingApprovalRow,
  PersistedSession,
  ReapedSession,
  SessionRow,
} from '../protocol'

describe('dbWorker dispatcher', () => {
  let db: Database.Database

  beforeEach(() => {
    db = new Database(':memory:')
    applyPragmas(db)
    runMigrations(db)
  })

  afterEach(() => {
    db.close()
  })

  it('runs migrations and creates expected tables', () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>
    const names = tables.map(t => t.name)
    expect(names).toContain('sessions')
    expect(names).toContain('messages')
    expect(names).toContain('pending_approvals')
    expect(names).toContain('messages_fts')
    expect(names).toContain('migrations_meta')
  })

  it('insert_session + load_active_session round-trip', async () => {
    const deps = createDispatcher(db)
    const row: SessionRow = {
      id: 'conv-1',
      session_key: 'u-1:rpc:agent:default',
      source: 'rpc',
      user_id: 'u-1',
      team_id: null,
      channel_type: 'rpc',
      channel_id: 'agent',
      thread_id: null,
      model: null,
      model_selections: null,
      system_prompt_stable_hash: null,
      parent_session_id: null,
      started_at: Date.now() / 1000,
      ended_at: null,
      end_reason: null,
      message_count: 0,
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
    }
    await dispatch({ kind: 'insert_session', payload: row }, deps)
    const loaded = (await dispatch(
      { kind: 'load_active_session', sessionKey: row.session_key },
      deps
    )) as PersistedSession
    expect(loaded.session.id).toBe('conv-1')
    expect(loaded.messages).toHaveLength(0)
    expect(loaded.pending_approval).toBeNull()
  })

  it('uses bounded turn-index ranges for transcript windows and bounds', () => {
    const statements = prepareStatements(db)
    const windowStatements = [
      statements.selectMessagesBySessionNewestTurns,
      statements.selectMessagesBySessionTurnsBefore,
      statements.selectMessagesBySessionTurnsAfter,
    ]

    for (const statement of windowStatements) {
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${statement.source}`)
        .all({ session_id: 'conv-plan', limit: 20, before_turn: 100, after_turn: 0 }) as Array<{
        detail: string
      }>
      expect(
        plan.some(step =>
          step.detail.includes(
            'idx_messages_session_turn_ordinal (session_id=? AND turn_number>? AND turn_number<?)'
          )
        )
      ).toBe(true)
    }

    const boundsPlan = db
      .prepare(`EXPLAIN QUERY PLAN ${statements.selectSessionTurnBounds.source}`)
      .all({ session_id: 'conv-plan' }) as Array<{ detail: string }>
    expect(
      boundsPlan.filter(step => step.detail.includes('idx_messages_session_turn_ordinal')).length
    ).toBe(2)
  })

  it('returns exact transcript windows when turn numbers contain gaps', async () => {
    const deps = createDispatcher(db)
    const session = makeSession('conv-window', 'u-window:rpc:agent:chat-1')
    await dispatch({ kind: 'insert_session', payload: session }, deps)

    let ordinal = 0
    for (const turnNumber of [1, 3, 7, 8]) {
      for (const role of ['user', 'assistant'] as const) {
        await dispatch(
          {
            kind: 'insert_message',
            payload: {
              session_id: session.id,
              ordinal: ordinal++,
              role,
              content: `${role}-${turnNumber}`,
              content_parts: null,
              tool_call_id: null,
              tool_calls: null,
              tool_name: null,
              timestamp: turnNumber,
              token_count: null,
              finish_reason: role === 'assistant' ? 'stop' : null,
              spillover_ref: null,
              is_error: 0,
              turn_number: turnNumber,
            },
          },
          deps
        )
      }
    }

    const readTurns = async (query: {
      limit?: number
      beforeTurn?: number
      afterTurn?: number
    }) => {
      const page = (await dispatch(
        { kind: 'load_session_message_page', sessionKey: session.session_key, ...query },
        deps
      )) as { messages: MessageRow[] }
      return page.messages.map(message => message.turn_number)
    }

    await expect(readTurns({})).resolves.toEqual([1, 1, 3, 3, 7, 7, 8, 8])
    await expect(readTurns({ limit: 2 })).resolves.toEqual([7, 7, 8, 8])
    await expect(readTurns({ limit: 2, beforeTurn: 7 })).resolves.toEqual([1, 1, 3, 3])
    await expect(readTurns({ limit: 2, afterTurn: 1 })).resolves.toEqual([3, 3, 7, 7])
  })

  it('insert_message updates session counters', async () => {
    const deps = createDispatcher(db)
    const sessionRow = makeSession('conv-2', 'u-2:rpc:agent:default')
    await dispatch({ kind: 'insert_session', payload: sessionRow }, deps)
    await dispatch(
      {
        kind: 'insert_message',
        payload: {
          session_id: 'conv-2',
          ordinal: 0,
          role: 'user',
          content: 'hello',
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: Date.now() / 1000,
          token_count: null,
          finish_reason: null,
          spillover_ref: null,
          is_error: 0,
          turn_number: 1,
        },
      },
      deps
    )
    const row = db.prepare('SELECT message_count FROM sessions WHERE id = ?').get('conv-2') as {
      message_count: number
    }
    expect(row.message_count).toBe(1)
  })

  it('keeps incremental session summaries equal to a full recomputation', async () => {
    const deps = createDispatcher(db)
    const session = {
      ...makeSession('conv-summary', 'u-summary:rpc:agent:default'),
      started_at: 5,
    }
    await dispatch({ kind: 'insert_session', payload: session }, deps)

    const messages: MessageRow[] = [
      {
        session_id: session.id,
        ordinal: 0,
        role: 'user',
        content: 'question',
        content_parts: null,
        tool_call_id: null,
        tool_calls: null,
        tool_name: null,
        timestamp: 10,
        token_count: null,
        finish_reason: null,
        spillover_ref: null,
        is_error: 0,
        turn_number: 1,
      },
      {
        session_id: session.id,
        ordinal: 1,
        role: 'assistant',
        content: null,
        content_parts: null,
        tool_call_id: null,
        tool_calls: '[{"name":"search"}]',
        tool_name: null,
        timestamp: 11,
        token_count: null,
        finish_reason: 'tool_use',
        spillover_ref: null,
        is_error: 0,
        turn_number: 1,
      },
      {
        session_id: session.id,
        ordinal: 2,
        role: 'tool',
        content: 'result',
        content_parts: null,
        tool_call_id: 'tool-call-1',
        tool_calls: null,
        tool_name: 'search',
        timestamp: 12,
        token_count: null,
        finish_reason: null,
        spillover_ref: null,
        is_error: 0,
        turn_number: 1,
      },
      {
        session_id: session.id,
        ordinal: 3,
        role: 'assistant',
        content: 'answer',
        content_parts: null,
        tool_call_id: null,
        tool_calls: null,
        tool_name: null,
        timestamp: 13,
        token_count: null,
        finish_reason: 'stop',
        spillover_ref: null,
        is_error: 0,
        turn_number: 1,
      },
      {
        session_id: session.id,
        ordinal: 4,
        role: 'user',
        content: 'next question',
        content_parts: null,
        tool_call_id: null,
        tool_calls: null,
        tool_name: null,
        timestamp: 20,
        token_count: null,
        finish_reason: null,
        spillover_ref: null,
        is_error: 0,
        turn_number: 2,
      },
      {
        session_id: session.id,
        ordinal: 5,
        role: 'system',
        content: 'legacy metadata',
        content_parts: null,
        tool_call_id: null,
        tool_calls: null,
        tool_name: null,
        timestamp: 8,
        token_count: null,
        finish_reason: null,
        spillover_ref: null,
        is_error: 0,
        turn_number: null,
      },
    ]
    for (const message of messages) {
      await dispatch({ kind: 'insert_message', payload: message }, deps)
    }

    const readSummary = () =>
      db
        .prepare(
          `SELECT last_activity_at, turn_count, message_count
             FROM sessions
            WHERE id = ?`
        )
        .get(session.id)
    const incrementalSummary = readSummary()
    expect(incrementalSummary).toEqual({
      last_activity_at: 20,
      turn_count: 2,
      message_count: 3,
    })

    deps.statements.recomputeSessionMessageSummary.run({ id: session.id })
    expect(readSummary()).toEqual(incrementalSummary)
  })

  it('keeps session start as the activity floor when inserted messages are clock-skewed', async () => {
    const deps = createDispatcher(db)
    const session = {
      ...makeSession('conv-summary-skew', 'u-summary:rpc:agent:skew'),
      started_at: 100,
    }
    await dispatch({ kind: 'insert_session', payload: session }, deps)
    await dispatch(
      {
        kind: 'insert_message',
        payload: {
          session_id: session.id,
          ordinal: 0,
          role: 'user',
          content: 'clock-skewed question',
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: 20,
          token_count: null,
          finish_reason: null,
          spillover_ref: null,
          is_error: 0,
          turn_number: 1,
        },
      },
      deps
    )

    expect(
      db.prepare('SELECT last_activity_at FROM sessions WHERE id = ?').get(session.id)
    ).toEqual({ last_activity_at: 100 })
  })

  it('does not move session activity backward when replacing retained messages', async () => {
    const deps = createDispatcher(db)
    const session = {
      ...makeSession('conv-replace-activity', 'u-replace:rpc:agent:default'),
      started_at: 100,
    }
    await dispatch({ kind: 'insert_session', payload: session }, deps)
    db.prepare('UPDATE sessions SET last_activity_at = ? WHERE id = ?').run(200, session.id)

    await dispatch(
      {
        kind: 'replace_messages',
        sessionId: session.id,
        messages: [
          {
            session_id: session.id,
            ordinal: 0,
            role: 'user',
            content: 'retained summary',
            content_parts: null,
            tool_call_id: null,
            tool_calls: null,
            tool_name: null,
            timestamp: 150,
            token_count: null,
            finish_reason: null,
            spillover_ref: null,
            is_error: 0,
            turn_number: 1,
          },
        ],
      },
      deps
    )

    expect(
      db.prepare('SELECT last_activity_at FROM sessions WHERE id = ?').get(session.id)
    ).toEqual({ last_activity_at: 200 })
  })

  it('separates tool-call storage rows from visible messages and token counters', async () => {
    const deps = createDispatcher(db)
    await dispatch(
      { kind: 'insert_session', payload: makeSession('conv-2t', 'u-2t:rpc:agent:default') },
      deps
    )
    await dispatch(
      {
        kind: 'insert_message',
        payload: {
          session_id: 'conv-2t',
          ordinal: 0,
          role: 'assistant',
          content: 'hi',
          content_parts: null,
          tool_call_id: null,
          tool_calls: JSON.stringify([{ name: 'search', arguments: {} }]),
          tool_name: null,
          timestamp: Date.now() / 1000,
          token_count: null,
          finish_reason: 'tool_use',
          spillover_ref: null,
          is_error: 0,
          turn_number: 1,
        },
      },
      deps
    )
    const row = db
      .prepare(
        'SELECT message_count, tool_call_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM sessions WHERE id = ?'
      )
      .get('conv-2t') as Record<string, number>
    expect(row.message_count).toBe(0)
    expect(row.tool_call_count).toBe(1)
    // tokens stay at DEFAULT 0 — only update_session_counters writes them
    expect(row.input_tokens).toBe(0)
    expect(row.output_tokens).toBe(0)
    expect(row.cache_read_tokens).toBe(0)
    expect(row.cache_write_tokens).toBe(0)
  })

  it('update_session_counters accumulates token deltas additively', async () => {
    const deps = createDispatcher(db)
    await dispatch(
      { kind: 'insert_session', payload: makeSession('conv-2u', 'u-2u:rpc:agent:default') },
      deps
    )
    await dispatch(
      {
        kind: 'update_session_counters',
        sessionId: 'conv-2u',
        counters: {
          inputTokensDelta: 100,
          outputTokensDelta: 40,
          cacheReadTokensDelta: 10,
          cacheWriteTokensDelta: 5,
        },
      },
      deps
    )
    await dispatch(
      {
        kind: 'update_session_counters',
        sessionId: 'conv-2u',
        counters: {
          inputTokensDelta: 50,
          outputTokensDelta: 20,
          cacheReadTokensDelta: 3,
          cacheWriteTokensDelta: 0,
        },
      },
      deps
    )
    const row = db
      .prepare(
        'SELECT message_count, tool_call_count, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM sessions WHERE id = ?'
      )
      .get('conv-2u') as Record<string, number>
    expect(row.input_tokens).toBe(150)
    expect(row.output_tokens).toBe(60)
    expect(row.cache_read_tokens).toBe(13)
    expect(row.cache_write_tokens).toBe(5)
    // counter-only updates must not invent messages/tool calls
    expect(row.message_count).toBe(0)
    expect(row.tool_call_count).toBe(0)
  })

  it('update_session_counters sets cache_tokens_reported sticky (migration 006)', async () => {
    const deps = createDispatcher(db)
    await dispatch(
      { kind: 'insert_session', payload: makeSession('conv-cr', 'u-cr:rpc:agent:default') },
      deps
    )
    const read = () =>
      (
        db
          .prepare('SELECT cache_tokens_reported AS r FROM sessions WHERE id = ?')
          .get('conv-cr') as {
          r: number
        }
      ).r

    // not reported → stays 0
    await dispatch(
      { kind: 'update_session_counters', sessionId: 'conv-cr', counters: { cacheReported: false } },
      deps
    )
    expect(read()).toBe(0)
    // reported → flips to 1
    await dispatch(
      { kind: 'update_session_counters', sessionId: 'conv-cr', counters: { cacheReported: true } },
      deps
    )
    expect(read()).toBe(1)
    // not reported again → stays 1 (sticky OR)
    await dispatch(
      { kind: 'update_session_counters', sessionId: 'conv-cr', counters: { cacheReported: false } },
      deps
    )
    expect(read()).toBe(1)
  })

  it('insert_message persists per-turn token columns (migration 005), null when omitted', async () => {
    const deps = createDispatcher(db)
    await dispatch(
      { kind: 'insert_session', payload: makeSession('conv-mt', 'u-mt:rpc:agent:default') },
      deps
    )
    const base = {
      session_id: 'conv-mt',
      role: 'assistant' as const,
      content: 'hi',
      content_parts: null,
      tool_call_id: null,
      tool_calls: null,
      tool_name: null,
      timestamp: Date.now() / 1000,
      token_count: null,
      finish_reason: 'stop',
      spillover_ref: null,
      is_error: 0 as const,
    }
    // Stamped final message of a turn.
    await dispatch(
      {
        kind: 'insert_message',
        payload: {
          ...base,
          ordinal: 0,
          turn_number: 1,
          input_tokens: 120,
          output_tokens: 45,
          cache_read_tokens: 10,
          cache_write_tokens: 0,
        },
      },
      deps
    )
    // A message that omits the token fields → bound as NULL (no throw).
    await dispatch(
      { kind: 'insert_message', payload: { ...base, ordinal: 1, turn_number: 2 } },
      deps
    )
    const rows = db
      .prepare(
        'SELECT ordinal, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM messages WHERE session_id = ? ORDER BY ordinal'
      )
      .all('conv-mt') as Array<Record<string, number | null>>
    expect(rows[0]).toMatchObject({
      input_tokens: 120,
      output_tokens: 45,
      cache_read_tokens: 10,
      cache_write_tokens: 0,
    })
    expect(rows[1]).toMatchObject({
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
    })
  })

  it('FTS search still works after migration 005 added columns to messages', async () => {
    const deps = createDispatcher(db)
    await dispatch(
      { kind: 'insert_session', payload: makeSession('conv-fts', 'u-fts:rpc:agent:default') },
      deps
    )
    await dispatch(
      {
        kind: 'insert_message',
        payload: {
          session_id: 'conv-fts',
          ordinal: 0,
          role: 'user',
          content: 'pineapple pizza recipe',
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: Date.now() / 1000,
          token_count: null,
          finish_reason: null,
          spillover_ref: null,
          is_error: 0,
          turn_number: 1,
        },
      },
      deps
    )
    // makeSession sets sessions.user_id = id, and fts_search_messages scopes by it.
    const hits = (await dispatch(
      { kind: 'fts_search_messages', query: 'pineapple', userId: 'conv-fts', limit: 10 },
      deps
    )) as unknown[]
    expect(hits.length).toBe(1)
  })

  it('load_all_pending_approvals returns rows joined with session_key', async () => {
    const deps = createDispatcher(db)
    const sessionRow = {
      ...makeSession('conv-3', 'u-3:rpc:agent:default'),
      state: 'awaiting_approval',
      active_task_id: 'task-1',
    }
    await dispatch({ kind: 'insert_session', payload: sessionRow }, deps)
    const approvalRow = {
      request_id: 'req-1',
      session_id: 'conv-3',
      task_id: 'task-1',
      tool_name: 'shell_exec',
      tool_call_id: 'tc-1',
      parameters: '{}',
      description: 'test',
      context_snapshot: '[]',
      completed_results: null,
      intent_summary: null,
      source_message: null,
      registered_at: Date.now() / 1000,
      expires_at: Date.now() / 1000 + 3600,
      trace_context: null,
      reason: null,
      mcp_server_name: null,
    }
    await dispatch({ kind: 'insert_pending_approval', payload: approvalRow }, deps)
    const rows = (await dispatch({ kind: 'load_all_pending_approvals' }, deps)) as Array<{
      approval: { request_id: string }
      session_key: string
    }>
    expect(rows).toHaveLength(1)
    expect(rows[0].approval.request_id).toBe('req-1')
    expect(rows[0].session_key).toBe('u-3:rpc:agent:default')
  })

  describe('resolving a pending approval with update_session_state', () => {
    async function seedAwaitingApproval(deps: ReturnType<typeof createDispatcher>) {
      await dispatch(
        {
          kind: 'insert_session',
          payload: {
            ...makeSession('conv-deny', 'u-deny:rpc:agent:default'),
            state: 'awaiting_approval',
            active_task_id: 'task-deny',
          },
        },
        deps
      )
      await dispatch(
        {
          kind: 'insert_pending_approval',
          payload: {
            request_id: 'req-deny',
            session_id: 'conv-deny',
            task_id: 'task-deny',
            tool_name: 'review-server__write',
            tool_call_id: 'tc-1',
            parameters: '{}',
            description: 'test',
            context_snapshot: '[]',
            completed_results: null,
            intent_summary: null,
            source_message: null,
            registered_at: Date.now() / 1000,
            expires_at: Date.now() / 1000 + 3600,
            trace_context: null,
            reason: null,
            mcp_server_name: null,
          },
        },
        deps
      )
    }

    const denyOp = {
      kind: 'update_session_state' as const,
      sessionId: 'conv-deny',
      state: 'idle',
      activeTaskId: null,
      activeTraceContext: null,
      deniedToolsJson: JSON.stringify([{ tool: 'review-server__write', userId: 'u-deny' }]),
      deletePendingRequestId: 'req-deny',
    }

    function pendingCount() {
      return (
        db
          .prepare('SELECT COUNT(*) AS n FROM pending_approvals WHERE request_id = ?')
          .get('req-deny') as { n: number }
      ).n
    }

    function sessionRow() {
      return db
        .prepare('SELECT state, denied_tools FROM sessions WHERE id = ?')
        .get('conv-deny') as { state: string; denied_tools: string | null }
    }

    it('consumes the pending row and records the denial together', async () => {
      const deps = createDispatcher(db)
      await seedAwaitingApproval(deps)

      await dispatch(denyOp, deps)

      expect(pendingCount()).toBe(0)
      expect(sessionRow().state).toBe('idle')
      expect(JSON.parse(sessionRow().denied_tools!)).toEqual([
        { tool: 'review-server__write', userId: 'u-deny' },
      ])
    })

    it('keeps the pending row when recording the denial fails', async () => {
      const deps = createDispatcher(db)
      await seedAwaitingApproval(deps)
      db.exec(`CREATE TRIGGER fail_denial BEFORE UPDATE OF denied_tools ON sessions
               BEGIN SELECT RAISE(ABORT, 'injected denial write failure'); END`)

      await expect(dispatch(denyOp, deps)).rejects.toThrow('injected denial write failure')

      expect(pendingCount()).toBe(1)
      expect(sessionRow().state).toBe('awaiting_approval')
      expect(sessionRow().denied_tools ?? null).toBeNull()
    })

    it('rolls back the session and denial when consuming the pending row fails', async () => {
      const deps = createDispatcher(db)
      await seedAwaitingApproval(deps)
      db.exec(`CREATE TRIGGER fail_consume BEFORE DELETE ON pending_approvals
               BEGIN SELECT RAISE(ABORT, 'injected consume failure'); END`)

      await expect(dispatch(denyOp, deps)).rejects.toThrow('injected consume failure')

      expect(pendingCount()).toBe(1)
      expect(sessionRow().state).toBe('awaiting_approval')
      expect(sessionRow().denied_tools ?? null).toBeNull()
    })
  })

  describe('cancelling a turn with persist_turn_boundary', () => {
    const CANCEL_TEXT = '[Task cancelled by user before completion]'

    async function seedAwaitingApproval(deps: ReturnType<typeof createDispatcher>) {
      await dispatch(
        {
          kind: 'insert_session',
          payload: {
            ...makeSession('conv-cancel', 'u-cancel:rpc:agent:default'),
            state: 'awaiting_approval',
            active_task_id: 'task-cancel',
          },
        },
        deps
      )
      await dispatch(
        {
          kind: 'insert_pending_approval',
          payload: {
            request_id: 'req-cancel',
            session_id: 'conv-cancel',
            task_id: 'task-cancel',
            tool_name: 'review-server__write',
            tool_call_id: 'tc-1',
            parameters: '{}',
            description: 'test',
            context_snapshot: '[]',
            completed_results: null,
            intent_summary: null,
            source_message: null,
            registered_at: Date.now() / 1000,
            expires_at: Date.now() / 1000 + 3600,
            trace_context: null,
            reason: null,
            mcp_server_name: null,
          },
        },
        deps
      )
    }

    const cancelMessage: MessageRow = {
      session_id: 'conv-cancel',
      ordinal: 3,
      role: 'assistant',
      content: CANCEL_TEXT,
      content_parts: null,
      tool_call_id: null,
      tool_calls: null,
      tool_name: null,
      timestamp: Date.now() / 1000,
      token_count: null,
      finish_reason: 'stop',
      spillover_ref: null,
      is_error: 0,
      turn_number: 2,
    }

    const cancelOp = {
      kind: 'persist_turn_boundary' as const,
      message: cancelMessage,
      sessionId: 'conv-cancel',
      state: 'idle',
      activeTaskId: null,
      activeTraceContext: null,
      deletePendingRequestId: 'req-cancel',
    }

    function pendingCount() {
      return (
        db
          .prepare('SELECT COUNT(*) AS n FROM pending_approvals WHERE request_id = ?')
          .get('req-cancel') as { n: number }
      ).n
    }

    function sessionState() {
      return (
        db.prepare('SELECT state FROM sessions WHERE id = ?').get('conv-cancel') as {
          state: string
        }
      ).state
    }

    function storedMessages() {
      return db
        .prepare(
          'SELECT role, content, turn_number FROM messages WHERE session_id = ? ORDER BY ordinal'
        )
        .all('conv-cancel')
    }

    it('consumes the pending row together with the cancel message and the idle state', async () => {
      const deps = createDispatcher(db)
      await seedAwaitingApproval(deps)
      expect(pendingCount()).toBe(1)

      await dispatch(cancelOp, deps)

      expect(pendingCount()).toBe(0)
      expect(sessionState()).toBe('idle')
      expect(storedMessages()).toEqual([
        { role: 'assistant', content: CANCEL_TEXT, turn_number: 2 },
      ])
    })

    it('keeps the pending row when the cancel message cannot be stored', async () => {
      const deps = createDispatcher(db)
      await seedAwaitingApproval(deps)
      // Same (session_id, ordinal) as the cancel message: its insert hits the UNIQUE constraint.
      await dispatch(
        { kind: 'insert_message', payload: { ...cancelMessage, content: 'earlier reply' } },
        deps
      )

      await expect(dispatch(cancelOp, deps)).rejects.toThrow('UNIQUE constraint failed')

      expect(pendingCount()).toBe(1)
      expect(sessionState()).toBe('awaiting_approval')
    })

    it('rolls back the cancel when consuming the pending row fails', async () => {
      const deps = createDispatcher(db)
      await seedAwaitingApproval(deps)
      db.exec(`CREATE TRIGGER fail_consume BEFORE DELETE ON pending_approvals
               BEGIN SELECT RAISE(ABORT, 'injected consume failure'); END`)

      await expect(dispatch(cancelOp, deps)).rejects.toThrow('injected consume failure')

      expect(pendingCount()).toBe(1)
      expect(sessionState()).toBe('awaiting_approval')
      expect(storedMessages()).toEqual([])
    })
  })

  it('COORD-01 · update_session_state leaves a session ended by the reconcile ended, with no live sibling', async () => {
    const deps = createDispatcher(db)
    await dispatch(
      {
        kind: 'insert_session',
        // A channel session: only those end (an rpc one is refused).
        payload: {
          ...makeSession('conv-ended', 'u-e:telegram:chat-e:default'),
          source: 'telegram',
          channel_type: 'telegram',
          channel_id: 'chat-e',
          state: 'idle',
          active_task_id: 'task-old',
        },
      },
      deps
    )
    await dispatch(
      { kind: 'insert_session', payload: makeSession('conv-live', 'u-l:rpc:agent:default') },
      deps
    )
    await expect(
      dispatch(
        {
          kind: 'end_obsolete_approval_session',
          sessionId: 'conv-ended',
          endedAt: Date.now() / 1000,
          endReason: 'identity_changed',
        },
        deps
      )
    ).resolves.toEqual({ ended: true, sessionId: 'conv-ended' })

    await expect(
      dispatch(
        {
          kind: 'update_session_state',
          sessionId: 'conv-ended',
          state: 'idle',
          activeTaskId: 'task-new',
        },
        deps
      )
    ).resolves.toEqual({ ok: true })
    await dispatch(
      {
        kind: 'update_session_state',
        sessionId: 'conv-live',
        state: 'idle',
        activeTaskId: 'task-new',
      },
      deps
    )

    const selectRow = db.prepare(
      'SELECT state, active_task_id, end_reason FROM sessions WHERE id = ?'
    )
    const ended = selectRow.get('conv-ended') as {
      state: string
      active_task_id: string | null
      end_reason: string | null
    }
    expect(ended.state).toBe('ended')
    expect(ended.active_task_id).toBeNull()
    expect(ended.end_reason).toBe('identity_changed')
    // Liveness witness: the same op on a live session applies.
    const live = selectRow.get('conv-live') as { state: string; active_task_id: string | null }
    expect(live.state).toBe('idle')
    expect(live.active_task_id).toBe('task-new')
  })

  it.each([undefined, null, 'exact_invocation', 'turn_tools'] as const)(
    'round-trips an optional authorization scope through the real dispatcher: %s',
    async scope => {
      const deps = createDispatcher(db)
      const session = {
        ...makeSession('conv-scope', 'conv-scope:rpc:agent:scope'),
        state: 'awaiting_approval',
        active_task_id: '11111111-1111-4111-8111-111111111111',
      }
      await dispatch({ kind: 'insert_session', payload: session }, deps)
      const row: PendingApprovalRow = {
        request_id: 'req-scope',
        session_id: session.id,
        task_id: session.active_task_id,
        tool_name: 'shell_exec',
        tool_call_id: 'tc-scope',
        parameters: '{"command":"printf scoped"}',
        description: 'Scope round trip',
        context_snapshot: '[]',
        completed_results: null,
        intent_summary: null,
        source_message: null,
        registered_at: 0,
        expires_at: 9999999999,
        trace_context: null,
        reason: null,
        mcp_server_name: null,
        task_budget: JSON.stringify({
          elapsedActiveMs: 0,
          iterationsUsed: 0,
          durationMs: 30_000,
          maxIterations: 10,
        }),
        ...(scope === undefined ? {} : { authorization_scope: scope }),
      }
      await dispatch({ kind: 'insert_pending_approval', payload: row }, deps)
      const loaded = (await dispatch(
        { kind: 'load_active_session', sessionKey: session.session_key },
        deps
      )) as PersistedSession

      expect(loaded.pending_approval?.authorization_scope).toBe(scope ?? null)
      expect(reconstructPendingApproval(loaded.pending_approval!).authorization_scope).toBe(
        scope ?? undefined
      )
      expect(loaded.pending_approval?.parameters).toBe(row.parameters)
      expect(loaded.pending_approval?.tool_call_id).toBe(row.tool_call_id)
    }
  )

  it('projects the connect_required discriminator on the cold DB paths (page + summary)', async () => {
    const deps = createDispatcher(db)
    const session = {
      ...makeSession('conv-connect', 'conv-connect:rpc:agent:chat-1'),
      state: 'awaiting_approval',
      active_task_id: 'task-connect',
    }
    await dispatch({ kind: 'insert_session', payload: session }, deps)
    await dispatch(
      {
        kind: 'insert_pending_approval',
        payload: {
          request_id: 'req-connect',
          session_id: 'conv-connect',
          task_id: 'task-connect',
          tool_name: 'monday__list_boards',
          tool_call_id: 'tc-1',
          parameters: '{}',
          description: 'Connect monday to continue',
          context_snapshot: '[]',
          completed_results: null,
          intent_summary: null,
          source_message: null,
          registered_at: Date.now() / 1000,
          expires_at: Date.now() / 1000 + 3600,
          trace_context: null,
          reason: 'connect_required',
          mcp_server_name: 'monday',
        },
      },
      deps
    )

    // Cold path A — the specific-conversation rejoin (load_session_message_page).
    const page = (await dispatch(
      { kind: 'load_session_message_page', sessionKey: session.session_key },
      deps
    )) as { pending_approval: Record<string, unknown> | null }
    expect(page.pending_approval).toMatchObject({
      request_id: 'req-connect',
      tool_name: 'monday__list_boards',
      reason: 'connect_required',
      mcp_server_name: 'monday',
    })
    expect(page.pending_approval).not.toHaveProperty('provider')

    // Cold path B — the session-list summary projection (narrow SELECT).
    const summaries = (await dispatch(
      {
        kind: 'list_session_summaries_by_prefix',
        sessionKeyPrefix: 'conv-connect:rpc:',
        userId: 'conv-connect',
      },
      deps
    )) as Array<{ pending_approval: Record<string, unknown> | null }>
    expect(summaries).toHaveLength(1)
    expect(summaries[0].pending_approval).toMatchObject({
      request_id: 'req-connect',
      tool_name: 'monday__list_boards',
      reason: 'connect_required',
      mcp_server_name: 'monday',
    })
    expect(summaries[0].pending_approval).not.toHaveProperty('provider')
  })

  it('selects the earliest pending approval consistently for one session', async () => {
    const deps = createDispatcher(db)
    const session = {
      ...makeSession('conv-approval-order', 'u-3:rpc:agent:ordered'),
      state: 'awaiting_approval',
      active_task_id: 'task-1',
    }
    await dispatch({ kind: 'insert_session', payload: session }, deps)

    for (const [requestId, registeredAt] of [
      ['req-later', 20],
      ['req-earlier', 10],
    ] as const) {
      await dispatch(
        {
          kind: 'insert_pending_approval',
          payload: {
            request_id: requestId,
            session_id: session.id,
            task_id: 'task-1',
            tool_name: 'shell_exec',
            tool_call_id: `tc-${requestId}`,
            parameters: '{}',
            description: requestId,
            context_snapshot: '[]',
            completed_results: null,
            intent_summary: null,
            source_message: null,
            registered_at: registeredAt,
            expires_at: 100,
            trace_context: null,
            reason: null,
            mcp_server_name: null,
          },
        },
        deps
      )
    }

    const loaded = (await dispatch(
      { kind: 'load_active_session', sessionKey: session.session_key },
      deps
    )) as PersistedSession
    expect(loaded.pending_approval?.request_id).toBe('req-earlier')
  })

  it('reaps only pending approvals whose session cannot rehydrate the same task', async () => {
    const deps = createDispatcher(db)
    const now = Date.now()
    const sessions = [
      {
        ...makeSession('conv-valid', 'u:rpc:agent:valid'),
        state: 'awaiting_approval',
        active_task_id: 'task-valid',
      },
      makeSession('conv-idle', 'u:rpc:agent:idle'),
      {
        ...makeSession('conv-mismatch', 'u:rpc:agent:mismatch'),
        state: 'awaiting_approval',
        active_task_id: 'task-current',
      },
    ]
    for (const session of sessions) {
      await dispatch({ kind: 'insert_session', payload: session }, deps)
    }

    const insertApproval = async (requestId: string, sessionId: string, taskId: string) => {
      await dispatch(
        {
          kind: 'insert_pending_approval',
          payload: {
            request_id: requestId,
            session_id: sessionId,
            task_id: taskId,
            tool_name: 'shell_exec',
            tool_call_id: `tc-${requestId}`,
            parameters: '{}',
            description: 'test',
            context_snapshot: '[]',
            completed_results: null,
            intent_summary: null,
            source_message: null,
            registered_at: now / 1000,
            expires_at: now / 1000 + 3600,
            trace_context: null,
            reason: null,
            mcp_server_name: null,
          },
        },
        deps
      )
    }
    await insertApproval('req-valid', 'conv-valid', 'task-valid')
    await insertApproval('req-idle', 'conv-idle', 'task-idle')
    await insertApproval('req-mismatch', 'conv-mismatch', 'task-stale')

    const reaped = (await dispatch(
      { kind: 'reap_awaiting_approval_sessions', nowEpoch: now },
      deps
    )) as ReapedSession[]
    expect(reaped.map(row => row.sessionId)).toEqual(['conv-mismatch'])

    const approvals = db
      .prepare('SELECT request_id FROM pending_approvals ORDER BY request_id')
      .all() as Array<{ request_id: string }>
    expect(approvals.map(row => row.request_id)).toEqual(['req-valid'])

    const validRows = (await dispatch({ kind: 'load_all_pending_approvals' }, deps)) as Array<{
      approval: { request_id: string }
    }>
    expect(validRows.map(row => row.approval.request_id)).toEqual(['req-valid'])

    const mismatch = db
      .prepare('SELECT state, active_task_id FROM sessions WHERE id = ?')
      .get('conv-mismatch') as { state: string; active_task_id: string | null }
    expect(mismatch).toEqual({ state: 'idle', active_task_id: null })
  })

  it('R1-M1 — processing reaper leaves no phantom turn 0 for untracked-turn sessions', async () => {
    const deps = createDispatcher(db)
    const session = {
      ...makeSession('conv-reap-proc', 'u-reap:rpc:agent:proc'),
      state: 'processing',
      active_task_id: 'task-proc',
    }
    await dispatch({ kind: 'insert_session', payload: session }, deps)
    // A pre-existing message that never carried a turn number (e.g. a legacy
    // system row). MAX(turn_number) over it is SQL NULL — the reaper must not
    // coalesce that to a real turn 0.
    await dispatch(
      {
        kind: 'insert_message',
        payload: {
          session_id: session.id,
          ordinal: 0,
          role: 'system',
          content: 'legacy untracked message',
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: 5,
          token_count: null,
          finish_reason: null,
          spillover_ref: null,
          is_error: 0,
          turn_number: null,
        },
      },
      deps
    )

    await dispatch({ kind: 'reap_processing_sessions', nowEpoch: Date.now() }, deps)

    const page = (await dispatch(
      { kind: 'load_session_message_page', sessionKey: session.session_key },
      deps
    )) as {
      total_turns: number
      first_turn_number: number | null
      last_turn_number: number | null
    }
    expect(page.total_turns).toBe(0)
    expect(page.first_turn_number).toBeNull()
    expect(page.last_turn_number).toBeNull()
  })

  it('R1-M1 — awaiting-approval reaper leaves no phantom turn 0 for untracked-turn sessions', async () => {
    const deps = createDispatcher(db)
    // Orphan awaiting_approval session (no live approval row) with only an
    // untracked-turn message — the same MAX(turn_number) IS NULL path.
    const session = {
      ...makeSession('conv-reap-appr', 'u-reap:rpc:agent:appr'),
      state: 'awaiting_approval',
      active_task_id: 'task-appr',
    }
    await dispatch({ kind: 'insert_session', payload: session }, deps)
    await dispatch(
      {
        kind: 'insert_message',
        payload: {
          session_id: session.id,
          ordinal: 0,
          role: 'system',
          content: 'legacy untracked message',
          content_parts: null,
          tool_call_id: null,
          tool_calls: null,
          tool_name: null,
          timestamp: 5,
          token_count: null,
          finish_reason: null,
          spillover_ref: null,
          is_error: 0,
          turn_number: null,
        },
      },
      deps
    )

    const reaped = (await dispatch(
      { kind: 'reap_awaiting_approval_sessions', nowEpoch: Date.now() },
      deps
    )) as ReapedSession[]
    expect(reaped.map(row => row.sessionId)).toEqual(['conv-reap-appr'])

    const page = (await dispatch(
      { kind: 'load_session_message_page', sessionKey: session.session_key },
      deps
    )) as {
      total_turns: number
      first_turn_number: number | null
      last_turn_number: number | null
    }
    expect(page.total_turns).toBe(0)
    expect(page.first_turn_number).toBeNull()
    expect(page.last_turn_number).toBeNull()
  })

  it('integrity_check returns ok', async () => {
    const deps = createDispatcher(db)
    const r = (await dispatch({ kind: 'integrity_check' }, deps)) as {
      ok: boolean
      detail: string
    }
    expect(r.ok).toBe(true)
    expect(r.detail).toBe('ok')
  })

  it('B11 regression — fts_search_messages rejects non-ISO `since`', async () => {
    const deps = createDispatcher(db)
    const sessionRow = makeSession('conv-b11', 'u-b11:rpc:agent:default')
    await dispatch({ kind: 'insert_session', payload: sessionRow }, deps)
    await expect(
      dispatch(
        {
          kind: 'fts_search_messages',
          query: 'anything',
          userId: 'u-b11',
          channelType: undefined,
          since: '1000000', // bare numeric string — Date.parse would accept it
          limit: 10,
        },
        deps
      )
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  })

  it('B11 — fts_search_messages accepts a valid ISO 8601 `since`', async () => {
    const deps = createDispatcher(db)
    const sessionRow = makeSession('conv-b11b', 'u-b11b:rpc:agent:default')
    await dispatch({ kind: 'insert_session', payload: sessionRow }, deps)
    const rows = await dispatch(
      {
        kind: 'fts_search_messages',
        query: 'anything',
        userId: 'u-b11b',
        channelType: undefined,
        since: '2026-05-22T10:00:00Z',
        limit: 10,
      },
      deps
    )
    expect(Array.isArray(rows)).toBe(true)
  })

  it('update_session_approval_mode stores the mode and refuses a missing row', async () => {
    const deps = createDispatcher(db)
    await dispatch(
      { kind: 'insert_session', payload: makeSession('s-mode', 'u-mode:rpc:agent:mode') },
      deps
    )

    await expect(
      dispatch(
        { kind: 'update_session_approval_mode', sessionId: 's-mode', approvalMode: 'auto' },
        deps
      )
    ).resolves.toEqual({ ok: true })
    const stored = db.prepare('SELECT approval_mode FROM sessions WHERE id = ?').get('s-mode') as {
      approval_mode: string
    }
    expect(stored.approval_mode).toBe('auto')

    let error: (Error & { code?: string }) | undefined
    try {
      await dispatch(
        { kind: 'update_session_approval_mode', sessionId: 's-missing', approvalMode: 'auto' },
        deps
      )
    } catch (err) {
      error = err as Error & { code?: string }
    }
    expect(error?.code).toBe('APPROVAL_MODE_SESSION_NOT_FOUND')
    expect(error?.message).toContain('s-missing')
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 })
  })
})

function makeSession(id: string, sessionKey: string): SessionRow {
  return {
    id,
    session_key: sessionKey,
    source: 'rpc',
    user_id: id,
    team_id: null,
    channel_type: 'rpc',
    channel_id: 'agent',
    thread_id: null,
    model: null,
    model_selections: null,
    system_prompt_stable_hash: null,
    parent_session_id: null,
    started_at: Date.now() / 1000,
    ended_at: null,
    end_reason: null,
    message_count: 0,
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
  }
}
