import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as migration from '../020-clear-cancelled-approval-end-stamp'
import { createInProcessWorker } from '../../../core/conversation/persistence/__tests__/testHelpers'
import { PersistQueue } from '../../../core/conversation/persistence/persistQueue'
import { SessionSearchService } from '../../../core/sessionSearch/service'
import { runMigrations } from '../../migrate'
import { migrations } from '../index'

function seedPreMigrationDb(dbPath: string): Database.Database {
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE migrations_meta (
      name TEXT PRIMARY KEY,
      applied_at REAL NOT NULL
    );
  `)
  const record = db.prepare('INSERT INTO migrations_meta (name, applied_at) VALUES (?, 0)')
  for (const m of migrations) {
    if (m.name === migration.name) break
    m.up(db)
    record.run(m.name)
  }
  return db
}

describe('migration 020 — clear spurious cancelled approval end stamps', () => {
  const tmpDirs: string[] = []

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('sorts last, after 019', () => {
    expect(migrations.at(-1)?.name).toBe(migration.name)
    expect(migration.name).toBe('020-clear-cancelled-approval-end-stamp')
    expect(migrations.at(-2)?.name).toBe('019-sessions-approval-mode')
  })

  it('clears legacy cancelled stamps so live sessions survive retention sweep while truly ended sessions are swept', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clerum-m020-'))
    tmpDirs.push(tmpDir)
    const dbPath = path.join(tmpDir, 'state.db')

    const nowSec = Date.now() / 1000
    const oldSec = nowSec - 100 * 86400
    const recentSec = nowSec - 60

    const db = seedPreMigrationDb(dbPath)
    try {
      const insertSession = db.prepare(
        `INSERT INTO sessions (id, session_key, source, user_id, started_at, last_activity_at, ended_at, end_reason, state)
         VALUES (?, ?, 'rpc', 'u1', ?, ?, ?, ?, 'idle')`
      )
      const insertMessage = db.prepare(
        `INSERT INTO messages (session_id, ordinal, role, content, timestamp, is_error, turn_number)
         VALUES (?, ?, 'user', ?, ?, 0, ?)`
      )

      // Legacy row stamped by approval cancel 100 days ago, with later messages.
      insertSession.run(
        's-cancelled-approval',
        'u1:rpc:agent:cancelled',
        oldSec - 60,
        recentSec,
        oldSec,
        'cancelled'
      )
      insertMessage.run('s-cancelled-approval', 0, 'before cancel', oldSec - 30, 1)
      insertMessage.run('s-cancelled-approval', 1, 'after cancel', recentSec, 2)

      // Truly ended session older than cutoff (liveness witness).
      insertSession.run(
        's-truly-ended',
        'u1:rpc:agent:ended',
        oldSec - 60,
        oldSec,
        oldSec,
        'closed'
      )
      insertMessage.run('s-truly-ended', 0, 'ended message', oldSec - 30, 1)

      // Normal active session.
      insertSession.run('s-active', 'u1:rpc:agent:active', oldSec, recentSec, null, null)
      insertMessage.run('s-active', 0, 'still active', recentSec, 1)

      const result = runMigrations(db)
      expect(result).toEqual({
        applied: ['020-clear-cancelled-approval-end-stamp'],
        pending: [],
      })

      const repaired = db
        .prepare('SELECT ended_at, end_reason FROM sessions WHERE id = ?')
        .get('s-cancelled-approval') as { ended_at: number | null; end_reason: string | null }
      expect(repaired).toEqual({ ended_at: null, end_reason: null })

      const endedRow = db
        .prepare('SELECT ended_at, end_reason FROM sessions WHERE id = ?')
        .get('s-truly-ended') as { ended_at: number | null; end_reason: string | null }
      expect(endedRow).toEqual({ ended_at: oldSec, end_reason: 'closed' })

      // Idempotent re-run.
      migration.up(db)
      expect(
        db.prepare('SELECT ended_at, end_reason FROM sessions WHERE id = ?').get('s-truly-ended')
      ).toEqual({ ended_at: oldSec, end_reason: 'closed' })
    } finally {
      db.close()
    }

    // Boot-time retention sweep on the migrated DB deletes only the truly ended session.
    const handle = createInProcessWorker(dbPath)
    const persistQueue = new PersistQueue(handle.worker, {
      syncTimeoutMs: 2000,
      asyncTimeoutMs: 2000,
      stallTimeoutMs: 30_000,
    })
    try {
      const service = new SessionSearchService({ persistQueue })
      const deleted = await service.sweepRetention(90)
      expect(deleted).toBe(1)

      const remainingSessions = (
        handle.db.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: string }>
      ).map(r => r.id)
      expect(remainingSessions).toEqual(['s-active', 's-cancelled-approval'])

      const survivingMessages = (
        handle.db
          .prepare('SELECT content FROM messages WHERE session_id = ? ORDER BY ordinal')
          .all('s-cancelled-approval') as Array<{ content: string }>
      ).map(r => r.content)
      expect(survivingMessages).toEqual(['before cancel', 'after cancel'])
    } finally {
      await persistQueue.close()
    }
  })
})
