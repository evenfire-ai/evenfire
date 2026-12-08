import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { parseHostEpoch } from '@clerum/session-catalog-contract'
import * as migration from '../020-session-catalog-outbox'
import { runMigrations } from '../../migrate'
import { migrations } from '../index'

function tables(db: Database.Database): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{
      name: string
    }>
  ).map(row => row.name)
}

function meta(db: Database.Database): { db_id: string; epoch_seq: number; next_version: number } {
  return db
    .prepare('SELECT db_id, epoch_seq, next_version FROM catalog_meta WHERE id = 1')
    .get() as {
    db_id: string
    epoch_seq: number
    next_version: number
  }
}

describe('migration 020 — session catalog outbox', () => {
  // Appended after 021: the runner orders by list position and tracks names,
  // so the shared 020 prefix with 020-conversation-attachments is harmless.
  it('sorts right after 021', () => {
    const names = migrations.map(m => m.name)
    expect(migration.name).toBe('020-session-catalog-outbox')
    expect(names[names.indexOf(migration.name) - 1]).toBe('021-clear-cancelled-end-stamps')
  })

  it('creates the meta row once with an epoch the contract accepts; a re-run keeps the identity', () => {
    const db = new Database(':memory:')
    try {
      runMigrations(db)
      expect(tables(db)).toEqual(expect.arrayContaining(['catalog_meta', 'session_catalog_outbox']))
      const first = meta(db)
      expect(first).toMatchObject({ epoch_seq: 1, next_version: 1 })
      const parsed = parseHostEpoch(`${first.db_id}.${first.epoch_seq}`)
      expect(parsed.ok).toBe(true)

      db.prepare('UPDATE catalog_meta SET epoch_seq = 3, next_version = 9 WHERE id = 1').run()
      migration.up(db)
      expect(meta(db)).toEqual({ db_id: first.db_id, epoch_seq: 3, next_version: 9 })
      expect((db.prepare('SELECT COUNT(*) AS n FROM catalog_meta').get() as { n: number }).n).toBe(
        1
      )
      expect(() =>
        db.prepare("INSERT INTO catalog_meta (id, db_id) VALUES (2, 'x')").run()
      ).toThrow()
    } finally {
      db.close()
    }
  })

  it('a new state.db gets a new identity (H13)', () => {
    const a = new Database(':memory:')
    const b = new Database(':memory:')
    try {
      runMigrations(a)
      runMigrations(b)
      expect(meta(a).db_id).not.toBe(meta(b).db_id)
    } finally {
      a.close()
      b.close()
    }
  })

  it('down drops both tables and is idempotent', () => {
    const db = new Database(':memory:')
    try {
      runMigrations(db)
      migration.down(db)
      expect(tables(db)).not.toContain('catalog_meta')
      expect(tables(db)).not.toContain('session_catalog_outbox')
      migration.down(db)
    } finally {
      db.close()
    }
  })
})
