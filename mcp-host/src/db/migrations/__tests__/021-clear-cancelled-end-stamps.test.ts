import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import * as migration021 from '../021-clear-cancelled-end-stamps'
import { runMigrations } from '../../migrate'
import { migrations } from '../index'

type SessionRow = Record<string, unknown>

/**
 * A database at the state an older version left: every migration before 021
 * applied and recorded in `migrations_meta`, as the runner records them.
 */
function openDbBefore021(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec('CREATE TABLE migrations_meta (name TEXT PRIMARY KEY, applied_at REAL NOT NULL)')
  const record = db.prepare('INSERT INTO migrations_meta (name, applied_at) VALUES (?, 0)')
  for (const m of migrations) {
    if (m.name === migration021.name) break
    m.up(db)
    record.run(m.name)
  }
  return db
}

function insertSessionRow(
  db: Database.Database,
  row: {
    id: string
    state: string
    ended_at: number | null
    end_reason: string | null
  }
): void {
  db.prepare(
    `INSERT INTO sessions (
      id, session_key, source, user_id, channel_type, channel_id,
      started_at, last_activity_at, ended_at, end_reason,
      turn_count, message_count, tool_call_count,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cache_tokens_reported, state, active_task_id, approval_mode, linked_user_id
    ) VALUES (?, ?, 'rpc', 'u1', 'rpc', 'agent', 100, 150, ?, ?, 2, 4, 1, 10, 20, 0, 0, 0, ?, NULL, 'manual', NULL)`
  ).run(row.id, `u1:rpc:agent:${row.id}`, row.ended_at, row.end_reason, row.state)
}

/** The four rows NC4 (b) names: two live rows stamped by a cancel, an ended row, an unstamped row. */
function seedRows(db: Database.Database): void {
  insertSessionRow(db, {
    id: 'idle-cancelled',
    state: 'idle',
    ended_at: 1_700_000_000,
    end_reason: 'cancelled',
  })
  insertSessionRow(db, {
    id: 'awaiting-cancelled',
    state: 'awaiting_approval',
    ended_at: 1_700_000_100,
    end_reason: 'cancelled',
  })
  insertSessionRow(db, {
    id: 'ended-revoked',
    state: 'ended',
    ended_at: 1_700_000_200,
    end_reason: 'identity_revoked',
  })
  insertSessionRow(db, { id: 'idle-unstamped', state: 'idle', ended_at: null, end_reason: null })
}

function sessionRow(db: Database.Database, id: string): SessionRow {
  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined
  if (!row) throw new Error(`session ${id} has no row`)
  return row
}

function totalChanges(db: Database.Database): number {
  return (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
}

/** Runs `up` and returns the number of rows it changed. */
function upChanges(db: Database.Database): number {
  const before = totalChanges(db)
  migration021.up(db)
  return totalChanges(db) - before
}

describe('Migration 021 — clear end stamps a cancel left on live sessions (#1700)', () => {
  it('clears both stamp columns on the non-ended cancelled rows only, and a second run changes nothing', () => {
    const db = openDbBefore021()
    try {
      seedRows(db)
      const seeded = Object.fromEntries(
        ['idle-cancelled', 'awaiting-cancelled', 'ended-revoked', 'idle-unstamped'].map(id => [
          id,
          sessionRow(db, id),
        ])
      )

      // Witness that the statement matched: exactly the two stamped live rows.
      expect(upChanges(db)).toBe(2)

      for (const id of ['idle-cancelled', 'awaiting-cancelled']) {
        expect(sessionRow(db, id)).toEqual({ ...seeded[id], ended_at: null, end_reason: null })
      }
      expect(sessionRow(db, 'ended-revoked')).toEqual(seeded['ended-revoked'])
      expect(sessionRow(db, 'idle-unstamped')).toEqual(seeded['idle-unstamped'])

      expect(upChanges(db)).toBe(0)
    } finally {
      db.close()
    }
  })

  it('is registered: the runner applies it to a database an older version left', () => {
    const db = openDbBefore021()
    try {
      seedRows(db)

      const result = runMigrations(db)

      expect(result).toEqual({
        applied: [migration021.name, '020-session-catalog-outbox'],
        pending: [],
      })
      expect(
        db.prepare('SELECT name FROM migrations_meta WHERE name = ?').get(migration021.name)
      ).toEqual({ name: migration021.name })
      expect(sessionRow(db, 'idle-cancelled')).toMatchObject({ ended_at: null, end_reason: null })
      expect(sessionRow(db, 'ended-revoked')).toMatchObject({
        ended_at: 1_700_000_200,
        end_reason: 'identity_revoked',
      })
    } finally {
      db.close()
    }
  })
})
