/**
 * Migration 022 — outbox of the cross-agent session catalog.
 *
 * `session_catalog_outbox` holds one row per `rpc` session (PK `session_id`,
 * not `session_key`: a key can come back after a delete under a new id). Every
 * write that changes list metadata overwrites the row with the full post-commit
 * projection and a new version, in the same transaction as the change, so a
 * durable change without its event (or the reverse) is impossible by
 * construction. The publisher deletes a row only up to the version it sent.
 *
 * `catalog_meta` is a single row: `next_version` is monotonic per state.db, and
 * `<db_id>.<epoch_seq>` is the host epoch control-api orders by. `db_id` is
 * minted once here and never changes; `epoch_seq` only grows (rebuild start, or
 * a jump after control-api reveals that this state.db fell behind).
 */
import type { Database } from 'better-sqlite3'
import { randomUUID } from 'node:crypto'

export const name = '022-session-catalog-outbox'

export function up(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog_meta (
      id            INTEGER PRIMARY KEY CHECK (id = 1),
      db_id         TEXT    NOT NULL,
      epoch_seq     INTEGER NOT NULL DEFAULT 1 CHECK (epoch_seq >= 1),
      next_version  INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS session_catalog_outbox (
      session_id     TEXT    PRIMARY KEY,
      version        INTEGER NOT NULL,
      kind           TEXT    NOT NULL CHECK (kind IN ('upsert','delete')),
      payload        TEXT    NOT NULL,
      enqueued_at    REAL    NOT NULL,
      quarantined_at REAL
    );
    CREATE INDEX IF NOT EXISTS idx_session_catalog_outbox_version
      ON session_catalog_outbox(version) WHERE quarantined_at IS NULL;
  `)
  // Hyphen-free so the epoch matches `[A-Za-z0-9_-]{16,64}` with room to spare.
  // OR IGNORE: a re-run must never rotate the identity of an existing state.db.
  db.prepare('INSERT OR IGNORE INTO catalog_meta (id, db_id) VALUES (1, ?)').run(
    randomUUID().replace(/-/g, '')
  )
}

export function down(db: Database): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_session_catalog_outbox_version;
    DROP TABLE IF EXISTS session_catalog_outbox;
    DROP TABLE IF EXISTS catalog_meta;
  `)
}
