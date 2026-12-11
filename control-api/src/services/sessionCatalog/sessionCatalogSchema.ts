import type { DbClient } from '../../db.js'

export const SESSION_CATALOG_MIGRATION = '0163_session_catalog'

/**
 * Cross-agent session catalog: a versioned cache of desktop session metadata
 * per (host_ref, user_id, chat_id). The Host's state.db stays the source of
 * truth; mcp-host feeds this cache and rebuilds it on request.
 *
 * - `session_catalog_hosts` holds, per Host, the current epoch
 *   (`current_db_id`.`current_epoch_seq`) and the version watermarks. Every
 *   write for a Host takes `FOR UPDATE` on its row, which serializes batches
 *   and rebuild phases across control-api replicas.
 * - `session_catalog` uses a versioned soft delete (`deleted_at`): a physical
 *   delete would let an older snapshot row or a late retry find no conflict
 *   and resurrect the session. The title is stored only as AES-256-GCM
 *   ciphertext. The runtime role deletes rows (rebuild swap, tombstone purge).
 *   `pending_connect_server` / `pending_connect_request_id` are a pair, set
 *   only while an approval is pending.
 * - `session_catalog_hidden` has no foreign key to `session_catalog`: a user can
 *   hide a session the catalog does not hold yet.
 * - `session_catalog_rebuilds` allows at most one pending or running rebuild per
 *   Host.
 */
export async function applySessionCatalogSchema(db: Pick<DbClient, 'query'>): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS session_catalog_hosts (
      host_ref             TEXT PRIMARY KEY CHECK (host_ref ~ '^[a-z0-9]([-a-z0-9]*[a-z0-9])?$' AND char_length(host_ref) <= 253),
      current_db_id        TEXT NULL CHECK (current_db_id ~ '^[A-Za-z0-9_-]{16,64}$'),
      current_epoch_seq    BIGINT NULL CHECK (current_epoch_seq >= 1),
      last_applied_version BIGINT NOT NULL DEFAULT 0,
      max_known_version    BIGINT NOT NULL DEFAULT 0,
      needs_rebuild        BOOLEAN NOT NULL DEFAULT false,
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS session_catalog (
      host_ref          TEXT NOT NULL REFERENCES session_catalog_hosts(host_ref),
      user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chat_id           TEXT NOT NULL CHECK (char_length(chat_id) BETWEEN 1 AND 256),
      title_ct          BYTEA NULL CHECK (title_ct IS NULL OR octet_length(title_ct) BETWEEN 17 AND 1024),
      title_nonce       BYTEA NULL CHECK (title_nonce IS NULL OR octet_length(title_nonce) = 12),
      title_key_version TEXT NULL,
      started_at        TIMESTAMPTZ NOT NULL,
      last_activity_at  TIMESTAMPTZ NOT NULL,
      turn_count        INTEGER NOT NULL DEFAULT 0,
      message_count     INTEGER NOT NULL DEFAULT 0,
      state             TEXT NULL CHECK (state IS NULL OR char_length(state) BETWEEN 1 AND 64),
      active_task_id    TEXT NULL CHECK (active_task_id IS NULL OR char_length(active_task_id) BETWEEN 1 AND 256),
      pending_approval  BOOLEAN NOT NULL DEFAULT false,
      host_epoch        TEXT NOT NULL,
      version           BIGINT NOT NULL,
      deleted_at        TIMESTAMPTZ NULL,
      rebuild_mark      TEXT NULL,
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (host_ref, user_id, chat_id),
      CHECK ((title_ct IS NULL) = (title_nonce IS NULL) AND (title_ct IS NULL) = (title_key_version IS NULL))
    );
    CREATE INDEX IF NOT EXISTS session_catalog_read_idx ON session_catalog
      (user_id, last_activity_at DESC, host_ref ASC, chat_id ASC) WHERE deleted_at IS NULL;

    -- Kept out of CREATE TABLE IF NOT EXISTS, which does nothing on a table
    -- that already exists, and written to run again: columns are added only if
    -- missing and the named CHECKs only if absent. The runner never re-runs a
    -- recorded version, so a database that already recorded this migration
    -- without the pair gets it from a new migration with this same block.
    ALTER TABLE session_catalog ADD COLUMN IF NOT EXISTS pending_connect_server     TEXT NULL;
    ALTER TABLE session_catalog ADD COLUMN IF NOT EXISTS pending_connect_request_id TEXT NULL;
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conrelid = 'session_catalog'::regclass
                        AND conname = 'session_catalog_pending_connect_server_len') THEN
        ALTER TABLE session_catalog ADD CONSTRAINT session_catalog_pending_connect_server_len
          CHECK (pending_connect_server IS NULL OR char_length(pending_connect_server) BETWEEN 1 AND 253);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conrelid = 'session_catalog'::regclass
                        AND conname = 'session_catalog_pending_connect_request_id_len') THEN
        ALTER TABLE session_catalog ADD CONSTRAINT session_catalog_pending_connect_request_id_len
          CHECK (pending_connect_request_id IS NULL OR char_length(pending_connect_request_id) BETWEEN 1 AND 256);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conrelid = 'session_catalog'::regclass
                        AND conname = 'session_catalog_pending_connect_pair') THEN
        ALTER TABLE session_catalog ADD CONSTRAINT session_catalog_pending_connect_pair
          CHECK ((pending_connect_server IS NULL) = (pending_connect_request_id IS NULL));
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conrelid = 'session_catalog'::regclass
                        AND conname = 'session_catalog_pending_connect_needs_approval') THEN
        ALTER TABLE session_catalog ADD CONSTRAINT session_catalog_pending_connect_needs_approval
          CHECK (pending_connect_server IS NULL OR pending_approval);
      END IF;
    END $$;

    CREATE TABLE IF NOT EXISTS session_catalog_hidden (
      user_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      host_ref  TEXT NOT NULL,
      chat_id   TEXT NOT NULL CHECK (char_length(chat_id) BETWEEN 1 AND 256),
      hidden_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, host_ref, chat_id)
    );

    CREATE TABLE IF NOT EXISTS session_catalog_rebuilds (
      host_ref         TEXT NOT NULL,
      nonce            TEXT NOT NULL CHECK (nonce ~ '^[a-z0-9-]{8,64}$'),
      status           TEXT NOT NULL CHECK (status IN ('pending','running','completed','failed','superseded')),
      attempt          INTEGER NOT NULL DEFAULT 0,
      snapshot_epoch   TEXT NULL,
      snapshot_version BIGINT NULL,
      pages_received   INTEGER[] NOT NULL DEFAULT '{}',
      row_count        INTEGER NULL,
      error            TEXT NULL CHECK (error IS NULL OR error IN
                         ('timeout','incomplete_pages','superseded','unknown_host',
                          'attempts_exhausted','invalid_page')),
      registered_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      started_at       TIMESTAMPTZ NULL,
      completed_at     TIMESTAMPTZ NULL,
      PRIMARY KEY (host_ref, nonce)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS session_catalog_rebuilds_active_idx
      ON session_catalog_rebuilds (host_ref) WHERE status IN ('pending','running');

    REVOKE ALL PRIVILEGES ON TABLE
      session_catalog_hosts, session_catalog, session_catalog_hidden, session_catalog_rebuilds
      FROM PUBLIC;
    REVOKE ALL PRIVILEGES ON TABLE
      session_catalog_hosts, session_catalog, session_catalog_hidden, session_catalog_rebuilds
      FROM trace_maintenance_runtime, workflow_recipes_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE session_catalog TO control_api_runtime;
    GRANT SELECT, INSERT, UPDATE ON TABLE
      session_catalog_hosts, session_catalog_hidden, session_catalog_rebuilds
      TO control_api_runtime;
    REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE session_catalog FROM control_api_runtime;
    REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE
      session_catalog_hosts, session_catalog_hidden, session_catalog_rebuilds
      FROM control_api_runtime;
  `)
}
