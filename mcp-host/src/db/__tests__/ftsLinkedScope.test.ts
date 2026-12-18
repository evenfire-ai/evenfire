/**
 * S104 (R108, R109): session search under a linked id returns rows of sessions
 * with no linked id (unbound, or written by an older version) and rows bound to
 * that id, never rows bound to another id. Both FTS statements are covered.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { runMigrations } from '../migrate'
import { createDispatcher, dispatch } from '../worker/dispatcher'
import type { SessionRow } from '../worker/protocol'

const USER = 'u-fts-scope'

function sessionRow(id: string, sessionKey: string, linkedUserId: string | null): SessionRow {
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
    started_at: 1_700_000_000,
    last_activity_at: 1_700_000_000,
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
    linked_user_id: linkedUserId,
  }
}

describe('S104: FTS linked-id scope accepts unbound sessions', () => {
  let db: Database.Database
  let deps: ReturnType<typeof createDispatcher>

  beforeEach(async () => {
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    runMigrations(db)
    deps = createDispatcher(db)
    const rows: Array<[string, string | null]> = [
      ['sess-unbound', null],
      ['sess-a', 'linked-a'],
      ['sess-b', 'linked-b'],
    ]
    for (const [id, linked] of rows) {
      await dispatch(
        {
          kind: 'insert_session',
          payload: sessionRow(id, `${USER}:telegram:${id}:default`, linked),
        },
        deps
      )
      await dispatch(
        {
          kind: 'insert_message',
          payload: {
            session_id: id,
            ordinal: 0,
            role: 'user',
            content: `scopeword from ${id}`,
            content_parts: null,
            tool_call_id: null,
            tool_calls: null,
            tool_name: null,
            timestamp: 1_700_000_001,
            token_count: null,
            finish_reason: null,
            spillover_ref: null,
            is_error: 0,
            turn_number: 1,
          },
        },
        deps
      )
    }
  })

  afterEach(() => {
    db.close()
  })

  async function searchMessages(linkedUserId?: string): Promise<string[]> {
    const rows = (await dispatch(
      {
        kind: 'fts_search_messages',
        query: 'scopeword',
        userId: USER,
        limit: 10,
        ...(linkedUserId !== undefined ? { linkedUserId } : {}),
      },
      deps
    )) as Array<{ session_id: string }>
    return rows.map(r => r.session_id).sort()
  }

  async function searchByUser(linkedUserId?: string): Promise<string[]> {
    const rows = (await dispatch(
      {
        kind: 'fts_search',
        query: 'scopeword',
        userId: USER,
        limit: 10,
        ...(linkedUserId !== undefined ? { linkedUserId } : {}),
      },
      deps
    )) as Array<{ session_id: string }>
    return rows.map(r => r.session_id).sort()
  }

  it('fts_search_messages with linked id B returns the unbound row and the B row, not the A row', async () => {
    // Witness: all three rows match the query without the linked filter.
    expect(await searchMessages()).toEqual(['sess-a', 'sess-b', 'sess-unbound'])
    expect(await searchMessages('linked-b')).toEqual(['sess-b', 'sess-unbound'])
  })

  it('fts_search with linked id B returns the unbound row and the B row, not the A row', async () => {
    expect(await searchByUser()).toEqual(['sess-a', 'sess-b', 'sess-unbound'])
    expect(await searchByUser('linked-b')).toEqual(['sess-b', 'sess-unbound'])
  })
})
