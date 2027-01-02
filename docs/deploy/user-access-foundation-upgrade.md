# User Access Foundation Upgrade Note

This release adds server-side External REST user sessions to control-api: a
session record per sign-in, a password security epoch per user, and
revocations for V1 session tokens. Two control-api migrations create and fill
them. External REST and Profile UI change with it, so the rollout order below
matters.

## Rollout order

The place of Profile UI depends on the release you install:

- **v0.13.0 or v0.14.0:** follow the three steps and the rollback below as they are.
- **The release with [V2 user sessions](releases-and-upgrades.md#v2-user-sessions), or
  a later one:** leave Profile UI out of steps 2 and 3. Roll it out last, after
  control-api, rpc-proxy and mcp-host. To go back, start with Profile UI, and leave
  External REST for after control-api. That Profile UI asks for sessions that an
  earlier control-api cannot issue, so a password sign-in fails while the two are
  paired.

External REST goes before control-api in both cases.

The order is owned by `keyper-labs/evenfire-infra#143`. For this release it
replaces step 4 of the [general order](releases-and-upgrades.md#general-order)
(all images at once):

1. Run the control-api migration gate (the migration Job) and wait for it to
   finish.
2. Roll out External REST and Profile UI. Wait for `kubectl rollout status` on
   both, and check that no pod of an older ReplicaSet is left.
3. Roll out control-api and every other workload.

Rollback goes the other way: control-api first, then External REST and Profile
UI.

`keyper-labs/evenfire-infra#154` implements this order in the infra deploy
helper (it applies External REST and Profile UI first and waits for them before
control-api). Until it is merged on the infra repository's `main` and a dev
deploy log shows its `EDGE_PHASE apply` and `EDGE_PHASE settled` lines, run the
three steps by hand. With a single apply, old External REST pods meet the new
control-api, and team create, team switch and password reset fail (see
[The mixed window](#the-mixed-window)).

Before step 1:

- Check the database for state left by an earlier head of this change (see
  [Databases that ran an earlier head of this change](#databases-that-ran-an-earlier-head-of-this-change)).
- Check that `EXTERNAL_REST_API_CORS_ORIGIN` of `external-rest-api` lists the
  public Profile UI origin (scheme and host, no path):

  ```sh
  kubectl --context <context> -n profiles get deploy external-rest-api \
    -o jsonpath='{.spec.template.spec.containers[?(@.name=="external-rest-api")].env[?(@.name=="EXTERNAL_REST_API_CORS_ORIGIN")].value}'
  ```

  Profile UI reaches External REST through a same-origin rewrite, and External
  REST now refuses a browser mutation without a bearer token unless its
  `Origin` is in that list. If the Profile UI origin is missing, Profile UI
  login, logout, password reset, invitation accept and set-password answer
  `403 forbidden` "The browser request origin is not allowed." After step 2, a
  Profile UI password login must not answer that 403.

  Checked read-only on 2026-11-05: on clerum-dev and on production (`clerum`)
  the list holds the environment's app origin and its Profile UI origin; in
  both, cloudflared routes the Profile UI host to `profile-ui.profiles:3001`.
  The value lives in the infra repository, so check it again before each
  deploy.

- Ship the new Desktop build only after step 3.

For a database below `0130`, from the commit of `0130` in step 1 until the new
control-api is Ready in step 3, the old control-api cannot start new password
checks (the #1197 fence). Keep steps 2 and 3 short and use an off-peak window.
Google sign-in is not fenced. A later release
[removes that sign-in](releases-and-upgrades.md#google-id-token-sign-in-removed).

## The mixed window

Between steps 2 and 3, and during a rollback, the new External REST runs against
the old control-api. `external-rest-api/test/mixedVersion.baseControlApi.test.ts`
pins this pairing:

- Switch team and create team work. The old control-api ignores the session
  header.
- A password reset succeeds and asks the user to sign in again.
- A replayed invitation accept behaves as before this release: External REST
  sets the session cookie from the token the old control-api returns.
- A Profile UI sign-out gets the old control-api's `404 {"error":"Not Found"}`.
  External REST forwards it and clears the cookie, and Profile UI reports that
  the revocation was not confirmed.
- Native bearer tokens stay valid until their TTL, as before this release.
- `GET /api/v1/me` for a session the old control-api considers ended answers
  `404 {"error":"User not found"}`, as on `dev`.

The opposite pairing, old External REST against the new control-api, is not
supported: team create, team switch and password reset fail in it. This is why
External REST rolls out before control-api, and why it goes back after it. The
reason is only about External REST: it does not fix the place of Profile UI.

If the server does not confirm a sign-out (a 404 during the rollout window, a
503, or a network failure), Profile UI stops using the session cookie until the
next successful sign-in, a confirmed sign-out, or an accepted password reset,
and tells the user.

## Rollback residue

Session revocations and password epochs written by the new control-api are
ignored by the old one. The release installs database triggers and their
functions, and they stay after a rollback: `gfs_resource_changed_notify` on
`gfs_resources` (from `0141`), `gfs_authz_changed_notify` on `gfs_grants`,
`gfs_shares`, `gfs_desktop_operator_links`, `control_admin_users` and
`team_members`, `gfs_authz_changed_update_notify` on `control_admin_users` and
`team_members`, and `gfs_watch_session_update_notify` and
`gfs_watch_session_delete_notify` on `users` (from `0142` to `0147`). Every
matching write to those tables still sends a `pg_notify` on the
`gfs_resource_changed`, `gfs_authz_changed` or `gfs_watch_session` channel.
No write fails because of them: nothing in the old image listens on those
three channels, and the functions only call `pg_notify`, with payloads bounded
well below its 8000-byte limit. `pg_notify` makes the writer's commit fail only
if the notification queue is full; that queue is a single one for the whole
cluster (8 GB by default), and a notification leaves it as soon as every
listening session has read past it, which the old image's listeners on other
channels (`notification_queued`, `workflow_run_update`) keep doing. The one
cost is that transactions which notify serialize at commit, because PostgreSQL
takes a cluster-wide lock to append to the queue. On `users` and
`team_members` that cost does not reach the ordinary sign-in: the `users`
triggers fire only on a delete or when `lifecycle_state` or
`lifecycle_version` changes, and the `team_members` ones on an insert, a delete
or a change of `user_id` or `status`, so a sign-in that only refreshes
`name`, `picture` and `updated_at` on `users` and re-asserts an already active
membership does not notify. A sign-in that creates or reactivates a
membership, and every write to `gfs_resources`, `gfs_grants`, `gfs_shares` and
`gfs_desktop_operator_links`, does.

It also leaves state on `llm_allowed_models` that a rollback keeps: the six
columns of `0139_llm_catalog_prune_columns` (`enabled_managed_by`,
`auto_disabled_at`, `stale_since`, `stale_episode`, `deprecated_episode`,
`attention_ack`) and the `llm_allowed_models_track_episodes` trigger of
`0140`. The old image tolerates them: it never names the columns, every one
has a default or is nullable, and the trigger only maintains `stale_since` and
the episode counters on the rows the old image writes. A model the new image
pruned (disabled because the catalog dropped it and nobody used it) stays
disabled under the old image, which has no re-enable: turn it on by hand if
it returns to the catalog while the old image runs.

The old image never moves `enabled_managed_by`, so an operator change it makes
to a catalog-managed row leaves the row catalog-managed:

- A model turned on under the old image after the new one pruned it (by hand,
  or by old pods during the rollout) keeps `auto_disabled_at`, a state the new
  image never produces. After rolling forward again the prune can turn it off
  once more, and if the catalog lists it, its `stale` marker does not clear.
- A discovered model that was off and never pruned (its provider's auto-enable
  was off, or it was not eligible) and was turned on by hand under the old image
  is still catalog-managed after rolling forward. Once it is stale for the grace
  period and nobody uses it, the prune turns it off.
- The same holds for a discovered model renamed under an image released before
  renamed discovered models became manual (v0.12.x): the row keeps
  `source = 'discovery'`. Under an image that has that rule, the rename makes
  the row `manual`, and the prune never touches it.

Before or right after rolling forward, re-pin each such model as the
operator's choice (`PUT /admin/llm-models/:id` with `enabled: true` and
`pinEnabled: true`). The query below finds them among the discovered rows,
the only ones the prune acts on: the pruned ones by their `auto_disabled_at`,
the others by an admin audit entry written after `0140` was applied (sync
entries have no `detail`). It can also list a row
whose `enabled` an admin of the new image resent unchanged; re-pinning that one
only makes it the operator's.

```sql
SELECT t.id, t.provider, t.model
  FROM llm_allowed_models t
 WHERE t.enabled
   AND t.source = 'discovery'
   AND t.enabled_managed_by = 'catalog'
   AND (t.auto_disabled_at IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM llm_allowed_models_audit a
           WHERE a.provider = t.provider AND a.model = t.model
             AND a.detail ?| ARRAY['enabled', 'provider', 'model']
             AND a.created_at >= (SELECT applied_at FROM schema_migrations
                                   WHERE version = '0140_llm_catalog_prune_episodes')))
 ORDER BY t.provider, t.model;
```

Logout revokes only the token it receives. A V1 token issued before a team
switch stays valid until its own expiry: the current issuance lifetime is fixed
at 30 days (2592000 s), with no environment-variable override. Changing
Profile cookie retention does not shorten the signed token's authority. A new
Desktop build against the old External REST removes a rejected stored token as
before this release.

## Migration preconditions and size

- The target database has no migration version and no object from an earlier
  head of this change; the migration Job stops otherwise (see
  [Databases that ran an earlier head of this change](#databases-that-ran-an-earlier-head-of-this-change)).
  The release adds `0137_user_access_foundation`,
  `0138_legacy_password_security_epoch_backfill`,
  `0139_llm_catalog_prune_columns`, `0140_llm_catalog_prune_episodes`,
  `0141_gfs_resource_changed_notify`, `0142_gfs_authz_grants_notify`,
  `0143_gfs_authz_shares_notify`, `0144_gfs_authz_operator_links_notify`,
  `0145_gfs_authz_control_admins_notify`, `0146_gfs_authz_team_members_notify`
  and `0147_gfs_watch_session_users_notify`. A
  database where an earlier head of the catalog prune applied both parts as a
  single `0139` migration (branch profiles or local databases only) records
  `0139_llm_catalog_prune_columns` under its legacy alias without running it,
  and then runs `0140`.
- PostgreSQL 14 or later on Linux, or 15 or later on macOS, illumos or BSD (not
  Windows). The migration session sets `client_connection_check_interval`,
  which the server rejects on other platforms, so that a killed Job pod does
  not leave its backend holding the migration advisory lock.
- For a database already at `0136`, every statement of `0137` through `0147`
  waits at most 10 s for a lock (`lock_timeout`), and ordinary statements are
  bounded at 15 s (`statement_timeout`); the online index builds have their own
  120 s bound (below). The whole Job is bounded at 300 s
  (`activeDeadlineSeconds`).
- For a database at `0130` through `0135`, the missing versions through `0136`
  commit in one transaction under the 10 s lock and 15 s statement bounds, with
  no fence, then each of `0137` through `0147` in its own transaction.
- An existing database below `0130` must already have `0126` to `0128`; the
  Job stops with an error otherwise. For such a database the 10 s lock bound
  does not hold before `0137`. The Job first sets the `0130` password-login
  fence, which waits up to 60 s for a lock and allows 60 s per statement
  (`dev` capped the statement at the pool's 15 s). It
  then waits, with no limit of its own, until password checks already in
  progress finish. It then applies `0129` (when missing) through `0136` in one
  transaction. `0129` raises `lock_timeout` to 60 s and then sets it to 0 (no
  limit) for the rest of that transaction, so a lock wait there is bounded only
  by the 15 s statement timeout. In that case the only bound on the whole
  catch-up is the Job's 300 s deadline; plan the maintenance window for it.
- `0137_user_access_foundation` first builds five indexes online
  (`CREATE INDEX CONCURRENTLY`, which takes `ShareUpdateExclusiveLock`) on
  the existing tables `team_members`, `user_contexts`, `team_contexts`,
  `user_agents` and `team_agents`. Each build scans its table, and each runs
  under a 120 s `statement_timeout` of its own, inside the Job's 300 s. They
  took 0.1–0.3 s each at measured sizes. It then creates the three session
  tables, with foreign keys to `users`, and their four indexes inside its
  bounded transaction.
- `CREATE INDEX CONCURRENTLY` waits for every transaction older than itself.
  Each of those waits is a lock wait bounded by the 10 s `lock_timeout`; the
  120 s bound applies to the whole build statement. A transaction that stays
  open longer than 10 s (for example `pg_dump`) therefore makes each build
  attempt fail after about 10 s, and the Job fails on every attempt while that
  transaction lasts. Several overlapping shorter transactions can still keep a
  build waiting up to its 120 s bound. Do not run the migration during backups
  or other long transactions.
- The foreign keys to `users` take `SHARE ROW EXCLUSIVE` on `users` until
  `0137`'s transaction commits. Writes to `users` are blocked for that time.
  The wait for that lock is bounded at 10 s.
- `0138_legacy_password_security_epoch_backfill` copies `password_set_at` of
  every user that has one into the password epochs, in one `INSERT … SELECT`
  over `users`. It takes `AccessShareLock` on `users`, which does not block
  ordinary reads and writes but does conflict with operations that need
  `AccessExclusiveLock`, such as `TRUNCATE`, `DROP TABLE` or most
  `ALTER TABLE` forms. It must finish within the 15 s statement timeout.
  Measured at about 6 µs per row on one laptop, it reaches that timeout near
  2.4 million users and then fails without a partial write.
- `0139_llm_catalog_prune_columns` is the one statement of the release that
  takes an `AccessExclusiveLock` on a table the old images keep using:
  `llm_allowed_models`, for one `ALTER TABLE` that adds six columns. It is
  catalog-only (constant defaults, so no table rewrite; the `CHECK` is added
  `NOT VALID`, so no scan) and holds the lock for milliseconds, but while it
  waits for it every new reader of the table queues behind it. That wait is
  bounded by a `lock_timeout` of 2 s of its own, lower than the Job's 10 s: a
  reader transaction that stays open longer makes the attempt fail whole
  (nothing is applied) and the Job retries it within its `backoffLimit`. The
  readers that can queue for up to 2 s per attempt are control-api's admin
  model routes, the Host spec validation, the plugin-workload grant gate and
  the allowlist ConfigMap publisher, and the old image's catalog sync.
  mcp-host does not: it reads the published ConfigMap, not the table.
  If a transaction keeps the table through every attempt (a reader for 0139,
  or a catalog sync or admin write that outlasts the Job's 10 s for 0140),
  the Job exhausts its `backoffLimit` with `55P03` and the deploy stops. The
  migration that timed out is not applied; the ones before it stay committed.
  Rerun the Job once that transaction ends.
- `0140_llm_catalog_prune_episodes` never blocks a plain `SELECT` on
  `llm_allowed_models`. It starts by taking `EXCLUSIVE` on the table and holds
  it until it commits. Under that lock it validates the `CHECK`, backfills the
  new columns, replaces the episode trigger with `CREATE OR REPLACE TRIGGER`
  (it needs PostgreSQL 14, above) and creates `llm_catalog_prune_runs`.
  - Who waits: every write (`INSERT`, `UPDATE`, `DELETE`) and every row-locking
    read (`SELECT … FOR UPDATE` / `FOR SHARE`) waits for that whole transaction,
    and while the migration waits to get the lock (up to the Job's 10 s) new
    ones queue behind it too. Plain `SELECT`s never wait. In the old and new
    control-api the only row-locking read of the table is the
    `SELECT … FOR UPDATE` of `PUT /api/v1/admin/llm-models/:id` (the model
    editor, the Discovery panel's enable and disable, and a rename), so that
    route and every write (the catalog sync, model create and delete, the
    subscription catalog rebuilds) pause for the migration; reads (the model
    list, Host validation, the attention feed, the ConfigMap publisher) do not.
  - Why the lock comes first: asked for after the backfill has locked rows, the
    trigger's lock deadlocks with a write of the old image waiting on one of
    those rows; and without it a write could turn a row stale before the trigger
    exists, leaving it without `stale_since` or an episode.
  - Why `EXCLUSIVE` and not `SHARE ROW EXCLUSIVE`, which would let row-locking
    reads through: the old image's PUT locks its row with `FOR UPDATE` before its
    `UPDATE`, and `SHARE ROW EXCLUSIVE` does not conflict with that first step,
    so the migration would get the lock in the middle of the PUT and deadlock
    with its `UPDATE`.
  - Rows the old image inserts after the migration Job and until the rollout
    completes keep `enabled_managed_by = 'operator'`: the catalog prune never
    touches them, which is the safe side.
- `0138` rejects V1 sessions issued at or before the second of a user's
  `password_set_at`. Before this backfill, setting or changing a password did
  not revoke the user's existing sessions. Affected users are those whose
  password was first set or changed within the V1 session lifetime before the
  migration: 12 hours for the prior tagged release, or seven days only for
  development deployments that adopted the #1356 default before `0138`. Their
  sessions issued at or before the password event's second are rejected and
  they must sign in again. This includes the session issued in the same second
  that an invited user first sets a password, and the Profile UI session a user
  changes their password from. The backfill sets `valid_after` only for users
  with `password_set_at`; no other users' sessions are affected. The 30-day
  default was introduced after this migration.
- `0141_gfs_resource_changed_notify` creates (or replaces) the function
  `gfs_resource_changed_notify()` and the `AFTER INSERT OR UPDATE OR DELETE`
  row trigger of the same name on the existing table `gfs_resources`, in one
  bounded transaction. `CREATE OR REPLACE FUNCTION` and the `REVOKE` on it take
  no table lock. `CREATE OR REPLACE TRIGGER` takes `SHARE ROW EXCLUSIVE` on
  `gfs_resources` until `0141`'s transaction commits: inserts, updates and
  deletes on `gfs_resources` (from control-api and the GFS controller) are
  blocked for that time, plain reads are not. The wait for that lock is bounded
  at 10 s (`lock_timeout`), with no retry inside the Job, so a transaction
  that has written to `gfs_resources` and stays open longer fails that Job
  attempt. While the migration waits, later writes to `gfs_resources` queue
  behind it. The migration neither scans nor rewrites the table, so its duration
  does not depend on its size.
- `0142_gfs_authz_grants_notify` through `0147_gfs_watch_session_users_notify`
  each run in their own bounded transaction (10 s `lock_timeout`, 15 s
  `statement_timeout`) and install `AFTER ROW` triggers on one existing table
  each. `0142` first creates (or replaces) the functions
  `gfs_authz_subject_key()`, `gfs_authz_subject_notify()`,
  `gfs_authz_user_notify()`, `gfs_authz_admin_notify()` and
  `gfs_watch_session_notify()`; `CREATE OR REPLACE FUNCTION` and the `REVOKE`
  on them take no table lock. Every `CREATE OR REPLACE TRIGGER` takes
  `SHARE ROW EXCLUSIVE` on its table until that migration's transaction
  commits: inserts, updates and deletes on the table are blocked for that time,
  plain reads are not. The tables are `gfs_grants` (`0142`), `gfs_shares`
  (`0143`), `gfs_desktop_operator_links` (`0144`), `control_admin_users`
  (`0145`, two triggers), `team_members` (`0146`, two triggers) and `users`
  (`0147`, two triggers). Each migration holds only its own table's lock, so no
  two of these tables are blocked at once. While a migration waits for its
  lock, later writes to that table queue behind it. None of them scans or
  rewrites its table, so their duration does not depend on table size.
- `0142` to `0145` wait at most 10 s for their lock, with no retry inside the
  Job: a transaction that has written to `gfs_grants`, `gfs_shares`,
  `gfs_desktop_operator_links` or `control_admin_users` and stays open longer
  fails that Job attempt. `team_members` and `users` are written by every
  sign-in, so `0146` and `0147` retry a lost lock wait (`lockRetries: 2`): after
  a 10 s `lock_timeout` the transaction rolls back, holds no lock, waits 1 s
  (then 2 s) and starts again, for at most three attempts. Each of the two can
  thus block sign-ins for up to about 30 s in total, in three 10 s windows
  spread over about 33 s (the 1 s and 2 s pauses hold no lock), before it
  fails the Job attempt; a transaction that has written to `team_members` or
  `users` and stays open longer than that fails it. Run the migration outside
  sign-in peaks.
- After the Job, `verify_db_migration_state` checks the grants of
  `workflow_recipes_runtime` against
  `deploy/scripts/workflow-recipes-runtime-access-profiles.tsv` (one row per
  relation; `dev` had 7) and
  `deploy/scripts/workflow-recipes-runtime-column-access-profiles.tsv` (6
  column rows; new in this release). A mismatch stops the deploy after `0137`
  through `0147` have committed, while the old control-api keeps serving. Compare
  the target database's grants with both files before step 1.
- `deploy/scripts/run-control-api-db-migration.sh` requires `--timeout` (or
  `TIMEOUT`) to be a number with a unit (`s`, `m` or `h`) and at least `360s`;
  it only sets how long the script waits. The Job deadline is fixed at 300 s by
  `control-api-migration-execution-policy.json`, which must sit next to the
  script.
- A terminal migration Job left by an earlier run is deleted with a UID
  precondition taken from the Job the script just read. If another caller
  replaced that Job in the meantime, the script stops instead of deleting it.

## Databases that ran an earlier head of this change

Earlier heads of this change recorded other migration versions (under several
four-character prefixes, decimal or hexadecimal such as `010a`, some below
`0130`, and `user_access_foundation` under the prefix `0131`, in some heads with
a larger body)
and created revision tables, catalog tables and `authorization_*` trigger
functions. The current migration runner does not drop them. Their triggers
would keep running for writers that no longer take the matching locks, so the
migration Job stops before `0137` when it finds any of them. Its error names
the versions, functions and tables it found.

The shared clusters (`clerum-dev` and production) never ran an earlier head:
the check query below returned no rows on both on 2026-11-06, with
`schema_migrations` at `0130_password_login_success_admission` and
`0129_workflow_schedules_concurrency_policy`. Branch profiles and local
databases may have.

Check query (read-only; run it as the control-api schema owner, with that
schema first in `search_path`):

```sql
SELECT 'version' AS kind, version AS name
  FROM schema_migrations
 WHERE substring(version from '^[0-9a-f]{4}_(.+)$') = ANY (ARRAY[
         'user_access_foundation',
         'invitation_delivery_commands',
         'catalog_utf8_ordering',
         'composable_catalog_revisions',
         'gfs_catalog_revision_components',
         'legacy_password_security_epoch_backfill',
         'user_access_foundation_definer_temp_shadow_hardening',
         'authorization_revision_delete_compatibility'
       ])
   AND version <> ALL (ARRAY[
         '0137_user_access_foundation',
         '0138_legacy_password_security_epoch_backfill'
       ])
UNION ALL
SELECT 'function', fn.oid::regprocedure::text
  FROM pg_proc fn
  JOIN pg_namespace fn_ns ON fn_ns.oid = fn.pronamespace
 WHERE fn_ns.nspname = current_schema()
   AND (fn.proname LIKE 'authorization\_bump\_%' ESCAPE '\'
     OR fn.proname LIKE 'authorization\_prelock\_%' ESCAPE '\'
     OR fn.proname = 'catalog_utf8_bytes')
UNION ALL
SELECT 'table', rel.relname::text
  FROM pg_class rel
  JOIN pg_namespace rel_ns ON rel_ns.oid = rel.relnamespace
 WHERE rel_ns.nspname = current_schema()
   AND rel.relname = ANY (ARRAY[
         'authorization_catalog_environment',
         'authorization_catalog_revision',
         'authorization_catalog_writer_components',
         'authorization_resource_revisions',
         'authorization_team_revisions',
         'authorization_user_revisions',
         'invitation_delivery_commands',
         'operational_catalog_source_state',
         'operational_relationships_staging',
         'operational_resource_index',
         'operational_resource_index_staging',
         'operational_resource_relationships'
       ])
 ORDER BY 1, 2;
```

No rows means the database is ready for step 1. If it returns rows:

- Branch profiles: delete and recreate the profile.
- Other databases: stop control-api, every migration Job and trace maintenance,
  then run `docs/deploy/sql/user-access-foundation-earlier-head-cleanup.sql`
  once, as the schema owner. It runs in one transaction. It drops the
  functions (with their triggers), the tables and the earlier-head indexes on
  existing tables, and deletes the earlier-head migration versions. It keeps
  `0137_user_access_foundation` and `0138_legacy_password_security_epoch_backfill`
  when they are present. Run the check query again (no rows), then run the
  migration Job.

## Governed trace retention migrations

`0157_governed_trace_retention_indexed` creates two partial indexes on
`public.infrastructure_telemetry_events` concurrently. Before its receipt is
recorded, a repeat of the supported migration Job reuses equivalent valid
indexes and rebuilds equivalent invalid ones. The runner rejects a same-name
index with a different definition. Keep external index DDL out of this
migration window.

If the Job reports `55P03` during a concurrent build, identify the writer or
old snapshot and the phase in `pg_stat_progress_create_index`. Wait for the
blocking transaction to finish before rerunning the supported Job. Each lock
wait has a 10 s bound. Each online index statement has its own 120 s bound,
within the Job's 300 s deadline and backoff limit of two. A build can exceed
its statement budget even without contention. Worker wake duration includes
work outside the database transaction.

`0158_governed_trace_retention_hardening` installs the final retention
definitions and records its version in one transaction. The
[migration registry](../../control-api/src/db.ts) accepts the earlier indexed
and hardening receipts as aliases and records their canonical versions without
replaying SQL. An existing receipt for the intermediate search-path migration
documented in the [upgrade tests](../../control-api/test/db.governedTraceRetention.realPostgres.integration.test.ts)
remains in the database. Use the approved migration image for reconciliation
because an obsolete checkpoint image could change the routine definitions
after the final receipt was recorded.

For acceptance, record these observations for the same candidate:

- The same migration Job UID before and after the wait, the successful Pod
  owned by that UID, its effective image ID, and successful SQL verification.
- The recorded 0157 and 0158 versions. In `pg_index`, check that
  `idx_infra_telemetry_retention_samples` and
  `idx_infra_telemetry_retention_other` are ready and valid. Verify their table,
  ordered keys and predicates against the migration plan.
- In `pg_proc`, verify `search_path=pg_catalog, pg_temp` on
  `governed_trace_prune_expired_events(text,integer)`,
  `governed_trace_prune_expired_costs(integer)`,
  `governed_trace_prune_expired_prompts(integer)`,
  `governed_trace_enforce_append_only()` and
  `governed_trace_assert_stream_integrity()`. Check their ownership and
  expected privileges.
- Successful runtime role reconciliation and actual connections using those
  roles. Verify the maintenance worker Pod's effective image and a normal
  cycle that starts after its rollout and the final database and role checks.
  Verify an authenticated governed-event read.

Once 0157 or its historical alias is recorded, the runner skips its index preparation. A missing,
invalid or different index at that point blocks acceptance and requires a
separate recovery decision. A mismatch in the final routine definitions
also blocks acceptance even when the 0158 receipt exists.

## What to tell users and operators

- Team budgets no longer cover direct-grant V1 workflow runs. Those runs are
  still recorded and budgeted by user, recipe, Host and LLM secret.
- A Google user who has only a pending invitation gets a session without a team
  until they accept the invitation. This applies only until you upgrade to the
  release that [removes that sign-in](releases-and-upgrades.md#google-id-token-sign-in-removed).
- Tell users who first set or changed their password within 12 hours before
  the migration (tagged-release installations), or within seven days only if a
  development deployment had adopted #1356 before `0138`, that sessions issued
  at or before that password event's second are invalidated and they must sign
  in again. This covers invited users setting their first password and users
  changing it in Profile UI; the backfill does not affect other sessions.

## Variables this release does not read

Pre-release builds of this change read the following control-api variables. The
release does not, so setting them has no effect. Remove them from any
environment that set them for those builds:

- `CONTROL_API_OPERATIONAL_ACCESS_INDEXER_ENABLED`,
  `CONTROL_API_OPERATIONAL_ACCESS_INDEXER_RETRY_MS`,
  `CONTROL_API_OPERATIONAL_ACCESS_READINESS_MAX_AGE_MS`;
- `CONTROL_API_USER_ACCESS_CATALOG_ACTIVATION_RECORD`,
  `CONTROL_API_USER_ACCESS_CATALOG_MODE`,
  `CONTROL_API_USER_ACCESS_TEAM_GFS_MEMBERSHIP_ADMISSION_LIMIT`;
- `CONTROL_API_USER_ACCESS_DESKTOP_ALL_TEAM_MODE`,
  `CONTROL_API_USER_ACCESS_PROFILE_V2_MODE`.

`CONTROL_API_USER_ACCESS_ACTION_CONTEXT_V2` and
`CONTROL_API_USER_ACCESS_RPC_DELEGATION_V2` are read (default `false`; the
second requires the first). Leave both unset: a Host refuses every request
that carries V2 authority, see [production.md](production.md).
