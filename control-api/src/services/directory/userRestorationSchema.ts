import type { DbClient } from '../../db.js'

export const USER_RESTORATION_OPERATIONS_MIGRATION = '0161_user_restoration_operations'

/**
 * Restore records for removed members.
 *
 * A record names the retirement it restores (`retired_lifecycle_version` and
 * `retirement_operation_id`), so a restore tied to an earlier removal can never
 * restore a later one. `via = 'invitation'` records are written `pending` with
 * the invitation id and complete when the member signs in; `via = 'control_ui'`
 * records are written `completed` and carry the idempotency key hash and request
 * fingerprint. `target_user_id` and `invitation_id` have no foreign key, so a
 * user or team deletion is never blocked by a record. The runtime role selects,
 * inserts and updates records; it never deletes them.
 */
export async function applyUserRestorationOperationsSchema(
  db: Pick<DbClient, 'query'>
): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_restoration_operations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      target_user_id UUID NOT NULL,
      actor_control_admin_id UUID NOT NULL
        REFERENCES control_admin_users(id) ON DELETE RESTRICT,
      reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 512),
      via TEXT NOT NULL CHECK (via IN ('control_ui', 'invitation')),
      invitation_id UUID NULL,
      retired_lifecycle_version BIGINT NOT NULL CHECK (retired_lifecycle_version > 0),
      retirement_operation_id UUID NOT NULL,
      teams JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'completed', 'cancelled')),
      restored_lifecycle_version BIGINT NULL,
      idempotency_key_hash TEXT NULL CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$'),
      request_fingerprint TEXT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
      request_id TEXT NULL CHECK (char_length(request_id) <= 256),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ NULL,
      CONSTRAINT user_restoration_operations_completion CHECK (
        (status = 'completed') = (restored_lifecycle_version IS NOT NULL AND completed_at IS NOT NULL)
      ),
      CONSTRAINT user_restoration_operations_invitation_via CHECK (
        via <> 'invitation' OR invitation_id IS NOT NULL
      ),
      CONSTRAINT user_restoration_operations_control_ui_via CHECK (
        via <> 'control_ui' OR (
          invitation_id IS NULL
          AND idempotency_key_hash IS NOT NULL
          AND request_fingerprint IS NOT NULL
        )
      )
    );

    CREATE UNIQUE INDEX IF NOT EXISTS user_restoration_operations_completed_retirement_uidx
      ON user_restoration_operations (target_user_id, retired_lifecycle_version)
      WHERE status = 'completed';

    CREATE UNIQUE INDEX IF NOT EXISTS user_restoration_operations_control_ui_idempotency_uidx
      ON user_restoration_operations (actor_control_admin_id, target_user_id, idempotency_key_hash)
      WHERE via = 'control_ui';

    CREATE UNIQUE INDEX IF NOT EXISTS user_restoration_operations_pending_invitation_uidx
      ON user_restoration_operations (invitation_id)
      WHERE status = 'pending';

    REVOKE ALL PRIVILEGES ON TABLE user_restoration_operations FROM PUBLIC;
    REVOKE ALL PRIVILEGES ON TABLE user_restoration_operations
      FROM trace_maintenance_runtime, workflow_recipes_runtime;
    GRANT SELECT, INSERT, UPDATE ON TABLE user_restoration_operations TO control_api_runtime;
    REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE user_restoration_operations
      FROM control_api_runtime;
  `)
}
