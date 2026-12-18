import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { parseHostEpoch } from '@clerum/session-catalog-contract'
import * as migration from '../022-session-catalog-outbox'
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

describe('migration 022 — session catalog outbox', () => {
  it('sorts right after 021', () => {
    const names = migrations.map(m => m.name)
    expect(migration.name).toBe('022-session-catalog-outbox')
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

  // Before the rename this migration shipped to dev clusters as
  // `020-session-catalog-outbox`; those state.db files record the old name, so
  // the runner applies 022 on top of the tables the old name already created.
  it('a state.db that already applied it as 020-session-catalog-outbox re-applies it as a no-op', () => {
    const db = new Database(':memory:')
    try {
      runMigrations(db)
      db.prepare(
        `UPDATE migrations_meta SET name = '020-session-catalog-outbox' WHERE name = ?`
      ).run(migration.name)
      db.prepare('UPDATE catalog_meta SET epoch_seq = 4, next_version = 12 WHERE id = 1').run()
      db.prepare(
        `INSERT INTO session_catalog_outbox (session_id, version, kind, payload, enqueued_at)
         VALUES ('s-1', 11, 'upsert', '{}', 1)`
      ).run()
      const before = meta(db)

      expect(runMigrations(db)).toEqual({ applied: [migration.name], pending: [] })

      expect(meta(db)).toEqual(before)
      expect((db.prepare('SELECT COUNT(*) AS n FROM catalog_meta').get() as { n: number }).n).toBe(
        1
      )
      expect(db.prepare('SELECT session_id, version FROM session_catalog_outbox').all()).toEqual([
        { session_id: 's-1', version: 11 },
      ])
    } finally {
      db.close()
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
