import type { DbClient } from '../db.js'
import { GFS_AUTHZ_CHANGED_CHANNEL } from '../services/gfsWatch/notifySchemas.js'

export const UNIFIED_IDENTITY_AUTHORITY_MIGRATION = '0175_unified_identity_authority'

/**
 * Schema for administrators who are member accounts. Everything here is inert
 * while `identity_authority` says `legacy`: no writer sets the new columns, and
 * no reader looks at them.
 *
 * Each migration after 0175_unified_identity_authority changes one live table,
 * so that no transaction holds the exclusive locks of two. A new reference to
 * `users` also blocks the writers of `users` until the transaction ends. A
 * writer that has changed a user and then needs the table is a deadlock, which
 * `lockRetries` covers.
 */

type Db = Pick<DbClient, 'query'>

/**
 * The deployment's authority record: one row that says who administers it.
 * `mode` is `legacy` while `control_admin_users` holds the administrators and
 * `canonical` once `users` does. A missing row means neither: whoever reads it
 * has to close setup and administration.
 *
 * `setup_state` moves from `setup_pending` to `initialized` once. The trigger
 * refuses the way back for every role, the owner included.
 *
 * An empty database gets this table before its first migration, when the
 * database roles do not exist yet. So nothing is granted here;
 * 0175_unified_identity_authority does that. Safe to call again.
 */
export async function createAuthorityTable(db: Db): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS identity_authority (
      singleton BOOLEAN PRIMARY KEY CHECK (singleton),
      deployment_id TEXT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('legacy', 'canonical')),
      setup_state TEXT NOT NULL CHECK (setup_state IN ('setup_pending', 'initialized')),
      setup_receipt JSONB NULL,
      activation_receipt JSONB NULL,
      sessions_valid_after TIMESTAMPTZ NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT identity_authority_canonical_deployment
        CHECK (mode <> 'canonical' OR (deployment_id IS NOT NULL AND btrim(deployment_id) <> ''))
    );

    CREATE OR REPLACE FUNCTION identity_authority_setup_once() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      RAISE EXCEPTION 'setup_state cannot go from % to %', OLD.setup_state, NEW.setup_state
        USING ERRCODE = 'check_violation';
    END;
    $$;
    REVOKE ALL ON FUNCTION identity_authority_setup_once() FROM PUBLIC;

    CREATE OR REPLACE TRIGGER identity_authority_setup_once
      BEFORE UPDATE ON identity_authority
      FOR EACH ROW
      WHEN (OLD.setup_state <> NEW.setup_state
            AND NOT (OLD.setup_state = 'setup_pending' AND NEW.setup_state = 'initialized'))
      EXECUTE FUNCTION identity_authority_setup_once();
  `)
}

/**
 * - `identity_authority`: see createAuthorityTable. A database that has no such
 *   table yet is an existing deployment, or one installed without the unified
 *   accounts, so it is recorded as `legacy` and `initialized`. A table that is
 *   there keeps what it holds, an absent row included: that row was lost, and
 *   writing `legacy` would hand administration back to the old accounts.
 * - `identity_admin_mappings`: which user a former administrator became.
 *   `registry_subject` is the id the Registry knows them by, if it is still the
 *   old one.
 * - `admin_operation_receipts`: the result of an operation, so that a repeated
 *   request returns it and writes nothing. The actor is a user id without a
 *   foreign key, as in the migration journal: a receipt outlives what it names.
 * - `complete_first_setup`: the one change of the record that the runtime role
 *   can make.
 *
 * The GFS roles read `mode`, which decides whose administrators they accept.
 *
 * On a fresh database 0062_governed_trace_runtime_roles has granted the runtime
 * role every table that existed, so all privileges are revoked first.
 */
async function applyUnifiedIdentityAuthority(db: Db): Promise<void> {
  const existing = await db.query(
    `SELECT to_regclass('public.identity_authority') IS NOT NULL AS present`
  )
  const present = (existing.rows[0] as { present: boolean } | undefined)?.present === true
  await createAuthorityTable(db)
  if (!present) {
    await db.query(`
      INSERT INTO identity_authority (singleton, mode, setup_state)
      VALUES (true, 'legacy', 'initialized')
    `)
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS admin_operation_receipts (
      actor_user_id UUID NOT NULL,
      operation TEXT NOT NULL,
      idempotency_key_hash TEXT NOT NULL CHECK (idempotency_key_hash ~ '^[0-9a-f]{64}$'),
      intent_fingerprint TEXT NOT NULL CHECK (intent_fingerprint ~ '^[0-9a-f]{64}$'),
      result JSONB NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (actor_user_id, operation, idempotency_key_hash)
    );

    CREATE OR REPLACE FUNCTION complete_first_setup(receipt JSONB) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      IF receipt IS NULL OR jsonb_typeof(receipt) <> 'object' THEN
        RAISE EXCEPTION 'first setup needs a receipt'
          USING ERRCODE = 'invalid_parameter_value';
      END IF;
      UPDATE public.identity_authority
         SET setup_state = 'initialized', setup_receipt = receipt, updated_at = now()
       WHERE mode = 'canonical' AND setup_state = 'setup_pending';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'first setup is not pending'
          USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    END;
    $$;

    CREATE TABLE IF NOT EXISTS identity_admin_mappings (
      legacy_admin_id UUID PRIMARY KEY REFERENCES control_admin_users(id) ON DELETE RESTRICT,
      user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT,
      registry_subject TEXT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    REVOKE ALL PRIVILEGES
      ON TABLE identity_authority, identity_admin_mappings, admin_operation_receipts
      FROM PUBLIC, control_api_runtime, trace_maintenance_runtime, workflow_recipes_runtime,
           gfs_controller, gfs_controller_reader;
    GRANT SELECT ON TABLE identity_authority, identity_admin_mappings TO control_api_runtime;
    GRANT SELECT, INSERT ON TABLE admin_operation_receipts TO control_api_runtime;
    GRANT SELECT (mode) ON TABLE identity_authority TO gfs_controller, gfs_controller_reader;

    REVOKE ALL ON FUNCTION complete_first_setup(JSONB)
      FROM PUBLIC, trace_maintenance_runtime, workflow_recipes_runtime,
           gfs_controller, gfs_controller_reader;
    GRANT EXECUTE ON FUNCTION complete_first_setup(JSONB) TO control_api_runtime;
  `)
}

/**
 * Adds a CHECK, or puts it in the place of an earlier one with the same name.
 * `knows` is a word of the new definition that the earlier one lacks: a second
 * run finds it and neither scans the table again nor takes its validation back.
 *
 * `notValid` leaves the scan to the runner, which does it after this
 * transaction without blocking writers (PR2_POST_SCHEMA_CONSTRAINT_VALIDATIONS).
 */
export async function ensureCheck(
  db: Db,
  check: { table: string; name: string; knows: string; expression: string; notValid?: boolean }
): Promise<void> {
  await db.query(`
    DO $check$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = '${check.table}'::regclass AND conname = '${check.name}'
           AND strpos(pg_get_constraintdef(oid), '${check.knows}') > 0
      ) THEN
        ALTER TABLE ${check.table}
          DROP CONSTRAINT IF EXISTS ${check.name},
          ADD CONSTRAINT ${check.name} CHECK (${check.expression})${check.notValid ? ' NOT VALID' : ''};
      END IF;
    END;
    $check$;
  `)
}

/**
 * - A canonical administrator can be the one who retired a user.
 * - A change of `is_administrator` or `admin_authority_generation` sends the two
 *   signals that a change of `control_admin_users` sends today: `u:<user_id>` on
 *   `gfs_authz_changed`, and one row in the outbox of the change stream.
 *
 * The triggers compare OLD and NEW instead of naming the columns with
 * `UPDATE OF`, which does not see a generation that a BEFORE trigger sets. The
 * WHEN keeps every other update of a user free of both.
 *
 * A null CHECK passes, and both `retired_by_type = '…'` and the length of
 * `retirement_reason` are null for a missing value. The two older arms stay as
 * they are, because an existing row may rely on that; the new one refuses a
 * missing type and a missing reason.
 */
async function applyUnifiedIdentityUsers(db: Db): Promise<void> {
  await db.query(`
    ALTER TABLE users
      ADD COLUMN IF NOT EXISTS retired_by_canonical_admin_user_id UUID NULL
        REFERENCES users(id) ON DELETE RESTRICT;
  `)
  await ensureCheck(db, {
    table: 'users',
    name: 'users_lifecycle_state_check',
    knows: 'retired_by_canonical_admin_user_id',
    notValid: true,
    expression: `
      (lifecycle_state = 'active'
        AND retired_at IS NULL
        AND retirement_reason IS NULL
        AND retired_by_type IS NULL
        AND retired_by_control_admin_id IS NULL
        AND retired_by_desktop_user_id IS NULL
        AND retired_by_canonical_admin_user_id IS NULL
        AND retirement_request_id IS NULL
        AND retirement_operation_id IS NULL)
      OR
      (lifecycle_state = 'retired'
        AND retired_at IS NOT NULL
        AND char_length(retirement_reason) BETWEEN 1 AND 512
        AND retirement_operation_id IS NOT NULL
        AND (
          (retired_by_type = 'control_admin'
            AND retired_by_control_admin_id IS NOT NULL
            AND retired_by_desktop_user_id IS NULL
            AND retired_by_canonical_admin_user_id IS NULL)
          OR
          (retired_by_type = 'platform_user'
            AND retired_by_control_admin_id IS NULL
            AND retired_by_desktop_user_id IS NOT NULL
            AND retired_by_canonical_admin_user_id IS NULL)
          OR
          (retired_by_type IS NOT DISTINCT FROM 'canonical_admin'
            AND retirement_reason IS NOT NULL
            AND retired_by_control_admin_id IS NULL
            AND retired_by_desktop_user_id IS NULL
            AND retired_by_canonical_admin_user_id IS NOT NULL)
        ))`,
  })
  await db.query(`
    CREATE OR REPLACE FUNCTION gfs_authz_account_notify() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
    BEGIN
      PERFORM pg_notify('${GFS_AUTHZ_CHANGED_CHANNEL}', 'u:' || NEW.id::text);
      RETURN NULL;
    END;
    $$;
    REVOKE ALL ON FUNCTION gfs_authz_account_notify() FROM PUBLIC;

    CREATE OR REPLACE TRIGGER gfs_authz_changed_update_notify
      AFTER UPDATE ON users
      FOR EACH ROW
      WHEN ((OLD.is_administrator, OLD.admin_authority_generation)
            IS DISTINCT FROM (NEW.is_administrator, NEW.admin_authority_generation))
      EXECUTE FUNCTION gfs_authz_account_notify();

    CREATE OR REPLACE TRIGGER entity_change_user_administrator
      AFTER UPDATE ON users
      FOR EACH ROW
      WHEN ((OLD.is_administrator, OLD.admin_authority_generation)
            IS DISTINCT FROM (NEW.is_administrator, NEW.admin_authority_generation))
      EXECUTE FUNCTION entity_change_capture_scope();
  `)
}

/**
 * The receipt of a retirement names a canonical administrator like the other
 * two kinds of actor: one id column, one arm of the CHECK, one unique key.
 */
async function applyUnifiedIdentityRetirementOperations(db: Db): Promise<void> {
  const table = 'desktop_user_retirement_operations'
  await db.query(`
    ALTER TABLE desktop_user_retirement_operations
      ADD COLUMN IF NOT EXISTS actor_canonical_admin_user_id UUID NULL
        CONSTRAINT desktop_user_retirement_operations_canonical_admin_fkey
        REFERENCES users(id) ON DELETE RESTRICT;
  `)
  await ensureCheck(db, {
    table,
    name: `${table}_actor_type_check`,
    knows: 'canonical_admin',
    expression: `actor_type IN ('control_admin', 'platform_user', 'canonical_admin')`,
  })
  await ensureCheck(db, {
    table,
    name: `${table}_check`,
    knows: 'actor_canonical_admin_user_id',
    expression: `
      (actor_type = 'control_admin'
        AND actor_control_admin_id IS NOT NULL
        AND actor_desktop_user_id IS NULL
        AND actor_canonical_admin_user_id IS NULL)
      OR
      (actor_type = 'platform_user'
        AND actor_control_admin_id IS NULL
        AND actor_desktop_user_id IS NOT NULL
        AND actor_canonical_admin_user_id IS NULL)
      OR
      (actor_type = 'canonical_admin'
        AND actor_control_admin_id IS NULL
        AND actor_desktop_user_id IS NULL
        AND actor_canonical_admin_user_id IS NOT NULL)`,
  })
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS desktop_user_retirement_operations_canonical_admin_key
      ON desktop_user_retirement_operations
         (operation, actor_canonical_admin_user_id, target_user_id, idempotency_key_hash)
      WHERE actor_type = 'canonical_admin';
  `)
}

/**
 * `regime` says which accounts an invitation belongs to. A canonical one was
 * issued by a user and creates or promotes a user, whose id it holds exactly
 * when it is accepted. Rows of a legacy writer keep the default.
 *
 * Two pending canonical invitations cannot have the same address, compared
 * without capitals and outer spaces. idx_control_admin_invitations_pending_email
 * still covers the rows of both regimes.
 */
async function applyUnifiedIdentityAdminInvitations(db: Db): Promise<void> {
  await db.query(`
    ALTER TABLE control_admin_invitations
      ADD COLUMN IF NOT EXISTS regime TEXT NOT NULL DEFAULT 'legacy',
      ADD COLUMN IF NOT EXISTS invited_by_canonical_admin_user_id UUID NULL
        CONSTRAINT control_admin_invitations_canonical_issuer_fkey
        REFERENCES users(id) ON DELETE RESTRICT,
      ADD COLUMN IF NOT EXISTS accepted_canonical_admin_user_id UUID NULL
        CONSTRAINT control_admin_invitations_canonical_acceptor_fkey
        REFERENCES users(id) ON DELETE RESTRICT;
  `)
  await ensureCheck(db, {
    table: 'control_admin_invitations',
    name: 'control_admin_invitations_regime_shape',
    knows: 'regime',
    expression: `
      (regime = 'legacy'
        AND invited_by_canonical_admin_user_id IS NULL
        AND accepted_canonical_admin_user_id IS NULL)
      OR
      (regime = 'canonical'
        AND invited_by_admin_id IS NULL
        AND accepted_admin_id IS NULL
        AND invited_by_canonical_admin_user_id IS NOT NULL
        AND (accepted_canonical_admin_user_id IS NOT NULL) = (status = 'accepted'))`,
  })
  await db.query(`
    CREATE INDEX IF NOT EXISTS control_admin_invitations_canonical_issuer_idx
      ON control_admin_invitations (invited_by_canonical_admin_user_id)
      WHERE status IN ('pending', 'opened');
    CREATE UNIQUE INDEX IF NOT EXISTS control_admin_invitations_pending_canonical_email_key
      ON control_admin_invitations (lower(btrim(email)))
      WHERE regime = 'canonical' AND status IN ('pending', 'opened');
  `)
}

// The user a request belongs to, with both generations it was made at, or none.
const SUBJECT_COLUMNS = `
      ADD COLUMN IF NOT EXISTS subject_user_id UUID NULL
        REFERENCES users(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS subject_password_generation BIGINT NULL,
      ADD COLUMN IF NOT EXISTS subject_admin_generation BIGINT NULL`
const NO_SUBJECT = `
        subject_user_id IS NULL
        AND subject_password_generation IS NULL
        AND subject_admin_generation IS NULL`
const WHOLE_SUBJECT = `
        subject_user_id IS NOT NULL
        AND subject_password_generation IS NOT NULL AND subject_password_generation > 0
        AND subject_admin_generation IS NOT NULL AND subject_admin_generation > 0`

/**
 * A password reset can name its user and the generations it was made at. The
 * reference cascades: removing a user without history deletes the row, and a
 * restrictive one would refuse that because of an old reset.
 */
async function applyUnifiedIdentityInvitations(db: Db): Promise<void> {
  await db.query(`ALTER TABLE invitations ${SUBJECT_COLUMNS};`)
  await ensureCheck(db, {
    table: 'invitations',
    name: 'invitations_subject_check',
    knows: 'subject_user_id',
    notValid: true,
    expression: `(${NO_SUBJECT}) OR (${WHOLE_SUBJECT})`,
  })
}

/** An email change belongs to one legacy administrator or to one user. */
async function applyUnifiedIdentityEmailChanges(db: Db): Promise<void> {
  await db.query(`
    ALTER TABLE control_admin_email_change_requests ${SUBJECT_COLUMNS},
      ALTER COLUMN admin_id DROP NOT NULL;
  `)
  await ensureCheck(db, {
    table: 'control_admin_email_change_requests',
    name: 'control_admin_email_change_requests_subject_check',
    knows: 'subject_user_id',
    expression: `
      (admin_id IS NOT NULL AND ${NO_SUBJECT}) OR (admin_id IS NULL AND ${WHOLE_SUBJECT})`,
  })
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS control_admin_email_change_requests_pending_subject_key
      ON control_admin_email_change_requests (subject_user_id)
      WHERE status = 'pending';
  `)
}

/**
 * Three forms of an operator link:
 * - legacy: parent and creator are legacy administrators;
 * - adopted: a legacy link whose parent also is a user. Its origin stays;
 * - canonical: parent and creator are users, and the legacy columns are empty.
 *
 * `deployment_operator` revokes without an id: it is whoever runs a command on
 * the deployment, and the reason and the audit event say why.
 *
 * The GFS roles read the parent of a link, not who created or revoked it.
 */
async function applyUnifiedIdentityOperatorLinks(db: Db): Promise<void> {
  const table = 'gfs_desktop_operator_links'
  await db.query(`
    ALTER TABLE gfs_desktop_operator_links
      ADD COLUMN IF NOT EXISTS canonical_admin_user_id UUID NULL
        CONSTRAINT gfs_desktop_operator_links_canonical_admin_fkey
        REFERENCES users(id) ON DELETE RESTRICT,
      ADD COLUMN IF NOT EXISTS created_by_canonical_admin_user_id UUID NULL
        CONSTRAINT gfs_desktop_operator_links_canonical_creator_fkey
        REFERENCES users(id) ON DELETE RESTRICT,
      ADD COLUMN IF NOT EXISTS revoked_by_canonical_admin_user_id UUID NULL
        CONSTRAINT gfs_desktop_operator_links_canonical_revoker_fkey
        REFERENCES users(id) ON DELETE RESTRICT,
      ALTER COLUMN control_admin_id DROP NOT NULL,
      ALTER COLUMN created_by DROP NOT NULL;
  `)
  await ensureCheck(db, {
    table,
    name: `${table}_origin_check`,
    knows: 'created_by_canonical_admin_user_id',
    expression: `
      (control_admin_id IS NOT NULL
        AND created_by IS NOT NULL
        AND created_by_canonical_admin_user_id IS NULL)
      OR
      (control_admin_id IS NULL
        AND created_by IS NULL
        AND canonical_admin_user_id IS NOT NULL
        AND created_by_canonical_admin_user_id IS NOT NULL)`,
  })
  await ensureCheck(db, {
    table,
    name: `${table}_lifecycle_check`,
    knows: 'revoked_by_canonical_admin_user_id',
    expression: `
      (state = 'active'
        AND revoked_at IS NULL
        AND revoked_by_type IS NULL
        AND revoked_by_id IS NULL
        AND revoked_by_control_admin_id IS NULL
        AND revoked_by_desktop_user_id IS NULL
        AND revoked_by_canonical_admin_user_id IS NULL
        AND revocation_reason IS NULL)
      OR
      (state = 'revoked'
        AND revoked_at IS NOT NULL
        AND revocation_reason IS NOT NULL
        AND (
          (revoked_by_type = 'control_admin'
            AND revoked_by_id IS NOT NULL
            AND revoked_by_control_admin_id = revoked_by_id
            AND revoked_by_desktop_user_id IS NULL
            AND revoked_by_canonical_admin_user_id IS NULL)
          OR
          (revoked_by_type = 'platform_user'
            AND revoked_by_id IS NULL
            AND revoked_by_control_admin_id IS NULL
            AND revoked_by_desktop_user_id IS NOT NULL
            AND revoked_by_canonical_admin_user_id IS NULL)
          OR
          (revoked_by_type IS NOT DISTINCT FROM 'canonical_admin'
            AND revoked_by_id IS NULL
            AND revoked_by_control_admin_id IS NULL
            AND revoked_by_desktop_user_id IS NULL
            AND revoked_by_canonical_admin_user_id IS NOT NULL)
          OR
          (revoked_by_type IS NOT DISTINCT FROM 'deployment_operator'
            AND revoked_by_id IS NULL
            AND revoked_by_control_admin_id IS NULL
            AND revoked_by_desktop_user_id IS NULL
            AND revoked_by_canonical_admin_user_id IS NULL)
        ))`,
  })
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS gfs_desktop_operator_links_active_canonical_admin_key
      ON gfs_desktop_operator_links (canonical_admin_user_id)
      WHERE state = 'active';
  `)
  await db.query(`
    GRANT SELECT (canonical_admin_user_id)
      ON gfs_desktop_operator_links TO gfs_controller, gfs_controller_reader;
  `)
}

/**
 * Which kind of account `operator_sub` and `operator_user_id` name. Null in
 * every earlier event: nothing infers it from an id.
 */
async function applyUnifiedIdentityAdministrativeEvents(db: Db): Promise<void> {
  await db.query(`
    ALTER TABLE administrative_events
      ADD COLUMN IF NOT EXISTS operator_identity_namespace TEXT NULL;
  `)
  await ensureCheck(db, {
    table: 'administrative_events',
    name: 'administrative_events_operator_namespace_check',
    knows: 'operator_identity_namespace',
    notValid: true,
    expression: `
      CASE
        WHEN operator_identity_namespace IS NULL THEN true
        WHEN operator_identity_namespace = 'canonical_admin' THEN
          operator_sub IS NOT NULL AND operator_user_id IS NOT NULL
          AND operator_sub = operator_user_id::text
        WHEN operator_identity_namespace = 'deployment_operator' THEN operator_user_id IS NULL
        ELSE operator_identity_namespace IN ('control_admin', 'platform_user')
      END`,
  })
}

/**
 * `created_by` and `reverted_by` are ids without a kind. An id with no type is
 * a legacy administrator: that is every earlier row, so nothing is backfilled.
 */
async function applyUnifiedIdentityChannelExclusions(db: Db): Promise<void> {
  await db.query(`
    ALTER TABLE external_channel_exclusions
      ADD COLUMN IF NOT EXISTS created_by_type TEXT NULL,
      ADD COLUMN IF NOT EXISTS reverted_by_type TEXT NULL;
  `)
  await ensureCheck(db, {
    table: 'external_channel_exclusions',
    name: 'external_channel_exclusions_actor_types_check',
    knows: 'created_by_type',
    expression: `
      (created_by_type IS NULL
        OR (created_by IS NOT NULL AND created_by_type IN ('control_admin', 'canonical_admin')))
      AND
      (reverted_by_type IS NULL
        OR (reverted_by IS NOT NULL AND reverted_by_type IN ('control_admin', 'canonical_admin')))`,
  })
}

/**
 * Which kind of account the administrator in `actor` is, and for a canonical one
 * the generation of the authority that was used. A row without a namespace is
 * history, or names no administrator. The ids have no foreign key, as before.
 */
async function addAdminActor(
  db: Db,
  input: {
    table: string
    /** What has to hold in a row that names an administrator. */
    actor: string
    generation: boolean
    notValid?: boolean
  }
): Promise<void> {
  const { table, actor, generation, notValid } = input
  await db.query(`
    ALTER TABLE ${table}
      ADD COLUMN IF NOT EXISTS admin_actor_namespace TEXT NULL
      ${generation ? ', ADD COLUMN IF NOT EXISTS admin_actor_generation BIGINT NULL' : ''};
  `)
  const without = generation ? 'admin_actor_generation IS NULL' : 'true'
  const withGeneration = generation
    ? 'admin_actor_generation IS NOT NULL AND admin_actor_generation > 0'
    : 'true'
  await ensureCheck(db, {
    table,
    name: `${table}_admin_actor_check`,
    knows: 'admin_actor_namespace',
    notValid,
    expression: `
      CASE
        WHEN admin_actor_namespace IS NULL THEN ${without}
        WHEN admin_actor_namespace = 'control_admin' THEN ${actor} AND ${without}
        WHEN admin_actor_namespace = 'canonical_admin' THEN ${actor} AND ${withGeneration}
        ELSE false
      END`,
  })
}

const applyUnifiedIdentityWorkflowRuns = (db: Db) =>
  addAdminActor(db, {
    table: 'workflow_runs',
    actor: `actor_type = 'admin' AND actor_id IS NOT NULL`,
    generation: true,
    notValid: true,
  })

/** The archive of workflow_runs, so that an archived run keeps both. */
const applyUnifiedIdentityWorkflowRunsAudit = (db: Db) =>
  addAdminActor(db, {
    table: 'workflow_runs_audit',
    actor: `triggerer_actor_type = 'admin' AND triggerer_admin_user_id IS NOT NULL`,
    generation: true,
    notValid: true,
  })

const applyUnifiedIdentityTriggerGrants = (db: Db) =>
  addAdminActor(db, {
    table: 'trigger_grants_audit',
    actor: 'operator_user_id IS NOT NULL',
    generation: true,
  })

const applyUnifiedIdentityTeamGrants = (db: Db) =>
  addAdminActor(db, {
    table: 'team_workflow_grants_audit',
    actor: 'actor_user_id IS NOT NULL',
    generation: false,
  })

const applyUnifiedIdentityRecipeTeams = (db: Db) =>
  addAdminActor(db, {
    table: 'workflow_recipe_allowed_teams_audit',
    actor: 'actor_user_id IS NOT NULL',
    generation: false,
  })

/** In the order in which the runner applies them. */
export const UNIFIED_IDENTITY_MIGRATIONS = Object.freeze([
  { version: UNIFIED_IDENTITY_AUTHORITY_MIGRATION, apply: applyUnifiedIdentityAuthority },
  { version: '0176_unified_identity_users', apply: applyUnifiedIdentityUsers },
  {
    version: '0177_unified_identity_retirement_operations',
    apply: applyUnifiedIdentityRetirementOperations,
  },
  {
    version: '0178_unified_identity_admin_invitations',
    apply: applyUnifiedIdentityAdminInvitations,
  },
  { version: '0179_unified_identity_invitations', apply: applyUnifiedIdentityInvitations },
  { version: '0180_unified_identity_email_changes', apply: applyUnifiedIdentityEmailChanges },
  { version: '0181_unified_identity_operator_links', apply: applyUnifiedIdentityOperatorLinks },
  {
    version: '0182_unified_identity_administrative_events',
    apply: applyUnifiedIdentityAdministrativeEvents,
  },
  {
    version: '0183_unified_identity_channel_exclusions',
    apply: applyUnifiedIdentityChannelExclusions,
  },
  { version: '0184_unified_identity_workflow_runs', apply: applyUnifiedIdentityWorkflowRuns },
  {
    version: '0185_unified_identity_workflow_runs_audit',
    apply: applyUnifiedIdentityWorkflowRunsAudit,
  },
  { version: '0186_unified_identity_trigger_grants', apply: applyUnifiedIdentityTriggerGrants },
  { version: '0187_unified_identity_team_grants', apply: applyUnifiedIdentityTeamGrants },
  { version: '0188_unified_identity_recipe_teams', apply: applyUnifiedIdentityRecipeTeams },
] as const)

export const UNIFIED_IDENTITY_MIGRATION_VERSIONS = UNIFIED_IDENTITY_MIGRATIONS.map(
  migration => migration.version
)
