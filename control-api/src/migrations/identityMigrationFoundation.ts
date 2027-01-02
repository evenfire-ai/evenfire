import type { DbClient } from '../db.js'

export const IDENTITY_MIGRATION_FOUNDATION_MIGRATION = '0174_identity_migration_foundation'

/**
 * Schema for moving control administrators into `users`. Nothing uses it yet:
 * every existing user stays a member, and no sign-in or permission reads it.
 *
 * - `users.is_administrator` and `users.admin_authority_generation`: whether the
 *   user is an administrator, and a number that a change of that authority
 *   raises. Emails and passwords have their own generation. The trigger refuses
 *   a lower number, because evidence tied to an older one would count again.
 * - `identity_migration_plans`: what was observed for one administrator, and
 *   the user id reserved for them. `observed_target_user_id` is the user who
 *   already exists for them, if there is one, so it never equals the reserved
 *   id. `credential_evidence` holds the algorithm, the cost and a fingerprint of
 *   both credentials, never a password hash.
 * - `identity_migration_journal`: one row per step and administrator. The rows
 *   of one request share `operation_id`. Only a `classify` writes several rows
 *   with one idempotency key, one per administrator, and the UNIQUE constraint
 *   keeps each of them single. It lets a NULL repeat, so a CHECK makes every
 *   `classify` name its administrator. (NULLS NOT DISTINCT needs PostgreSQL 15,
 *   and this schema has to run on 14.) For every other action the unique index
 *   keeps a key to one row, also for an `attest`, which covers all plans and
 *   names no administrator. So two parallel requests with one key cannot both be
 *   recorded.
 *
 * The two tables have no foreign key and no trigger: a plan and its history have
 * to outlive the administrator and the user they name, and must not add work to
 * a write of either. The runtime role can append to the journal and never change
 * it, and it cannot delete a plan.
 *
 * The change of `users` comes last, so that its exclusive lock is held only for
 * the statements that need it. The defaults are constants, so the table is not
 * rewritten; the CHECK reads every row once.
 *
 * Every statement can run again: a second run changes nothing.
 */
export async function applyIdentityMigrationFoundation(db: Pick<DbClient, 'query'>): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS identity_migration_plans (
      legacy_admin_id UUID PRIMARY KEY,
      proposed_user_id UUID NOT NULL UNIQUE,
      observed_target_user_id UUID NULL,
      revision BIGINT NOT NULL CHECK (revision > 0),
      classification TEXT NOT NULL
        CHECK (classification IN ('existing_user', 'absent_user', 'blocked', 'disabled_source')),
      blockers TEXT[] NOT NULL DEFAULT '{}',
      contenders JSONB NOT NULL,
      observed_session_version BIGINT NOT NULL,
      observed_target_admin_generation BIGINT NULL,
      observed_target_password_generation BIGINT NULL,
      observed_target_lifecycle_version BIGINT NULL,
      source_credential_class TEXT NOT NULL
        CHECK (source_credential_class IN ('supported', 'unsupported', 'unverified', 'absent')),
      target_credential_class TEXT NULL
        CHECK (target_credential_class IN ('supported', 'unsupported', 'unverified', 'absent')),
      credential_evidence JSONB NOT NULL,
      observation_digest TEXT NOT NULL CHECK (observation_digest ~ '^[0-9a-f]{64}$'),
      resolution JSONB NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK ((classification = 'blocked') = (cardinality(blockers) > 0)),
      CHECK (observed_target_user_id IS DISTINCT FROM proposed_user_id)
    );

    CREATE TABLE IF NOT EXISTS identity_migration_journal (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      operation_id UUID NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('classify', 'resolve', 'attest')),
      outcome TEXT NOT NULL,
      legacy_admin_id UUID NULL,
      target_user_id UUID NULL,
      prior_revision BIGINT NULL,
      new_revision BIGINT NULL,
      observation_digest TEXT NOT NULL CHECK (observation_digest ~ '^[0-9a-f]{64}$'),
      detail JSONB NOT NULL,
      actor_control_admin_id UUID NOT NULL,
      actor_session_version BIGINT NOT NULL,
      idempotency_key_hash TEXT NOT NULL CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$'),
      intent_fingerprint TEXT NOT NULL CHECK (intent_fingerprint ~ '^[0-9a-f]{64}$'),
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CHECK (action <> 'classify' OR legacy_admin_id IS NOT NULL),
      UNIQUE (actor_control_admin_id, action, idempotency_key_hash, legacy_admin_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_imj_single_row_idempotency_key
      ON identity_migration_journal (actor_control_admin_id, action, idempotency_key_hash)
      WHERE action <> 'classify';

    REVOKE ALL PRIVILEGES ON TABLE identity_migration_plans, identity_migration_journal
      FROM PUBLIC, control_api_runtime, trace_maintenance_runtime, workflow_recipes_runtime,
           gfs_controller, gfs_controller_reader;
    GRANT SELECT, INSERT, UPDATE ON TABLE identity_migration_plans TO control_api_runtime;
    GRANT SELECT, INSERT ON TABLE identity_migration_journal TO control_api_runtime;

    CREATE OR REPLACE FUNCTION users_admin_generation_monotonic() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      RAISE EXCEPTION 'admin_authority_generation cannot go from % to %',
        OLD.admin_authority_generation, NEW.admin_authority_generation
        USING ERRCODE = 'check_violation';
    END;
    $$;
    REVOKE ALL ON FUNCTION users_admin_generation_monotonic() FROM PUBLIC;

    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS is_administrator BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS admin_authority_generation BIGINT NOT NULL DEFAULT 1
        CONSTRAINT users_admin_authority_generation_positive CHECK (admin_authority_generation > 0);

    CREATE OR REPLACE TRIGGER users_admin_generation_monotonic
      BEFORE UPDATE ON users
      FOR EACH ROW
      WHEN (NEW.admin_authority_generation < OLD.admin_authority_generation)
      EXECUTE FUNCTION users_admin_generation_monotonic();

    GRANT SELECT (is_administrator, admin_authority_generation)
      ON users TO gfs_controller, gfs_controller_reader;
  `)
}
