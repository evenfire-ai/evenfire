# Control database backup and restore

`control-postgres` has no replication and no scheduled backup job. These two
scripts take a backup on demand and prove that it restores. Run both before an
upgrade that changes the database schema.

A backup holds account data, password hashes and other sensitive rows. **Access
to a backup equals access to all accounts.**

## What you need

- `kubectl` with access to `exec` into `deployment/control-postgres`.
- Docker on the machine that verifies the backup, with free disk for a second
  copy of the database. The check runs `postgres:16-alpine`, so the server must
  be Postgres 16.

## Take a backup and verify it

```bash
BACKUP=/path/outside/any/git/checkout/control-db-$(date -u +%Y%m%dT%H%M%SZ)

deploy/scripts/backup-control-postgres.sh \
  --context <kube-context> --namespace control-plane --output-dir "$BACKUP"

deploy/scripts/verify-backup-control-postgres.sh --backup-dir "$BACKUP"
```

A backup is usable only after the second command ends with `Verified`.

The first script writes three files, readable by you only (mode 600). It refuses
a directory inside a git checkout and a directory that already holds a backup.

| File            | Content                                                                              |
| --------------- | ------------------------------------------------------------------------------------ |
| `database.dump` | `pg_dump` custom format of the database named by `POSTGRES_DB`                       |
| `roles.sql`     | `pg_dumpall --globals-only --no-role-passwords`                                      |
| `manifest.txt`  | SHA-256 of both files, server version, newest migration, row counts, time and target |

The dump and the manifest facts come from one database snapshot, so the platform
can keep running. A run that fails leaves no `manifest.txt`. A killed run can
leave a `.partial.*` directory: delete it, it holds account data.

The second script restores the roles and then the database into a container with
no network and no published port, compares the result with the manifest, and
removes the container and its volume. If the database does not restore, the
Postgres error is kept in `restore-error.log` inside the backup directory,
because it can quote account data. If the script is killed so that it cannot
clean up, look for a `control-db-verify-*` container and remove it with
`docker rm -f -v <name>`.

## A tenant deployment

A tenant runs the same Deployment in its own namespace. Only the context and the
namespace change:

```bash
deploy/scripts/backup-control-postgres.sh \
  --context <kube-context> --namespace control-plane-<slug> --output-dir "$BACKUP"
```

Use one directory per tenant and per run.

## What the backup does not cover

- **Role passwords.** You create them again after a restore (see below).
- **Kubernetes Secrets**, including the database credentials, the connection
  strings and the signing keys. Protect them separately: without them a restored
  database is not enough to run the platform.
- **File system volumes**: agent workspaces, Global File System content and
  workflow output.
- **Other databases on the same server.** The manifest
  (`databases_not_backed_up`) and both scripts name any that exist.

## Storage, access and retention

The scripts set file permissions and nothing else. These are proposals; the
owner of the deployment decides and records the actual values.

- **Storage (required):** keep a backup encrypted, on an encrypted disk or in an
  encrypted bucket with no public access. The scripts do not encrypt.
- **Readers (proposal):** the named recovery owner and one deputy.
- **Retention (proposal):** 30 days. Keep a pre-upgrade backup until 14 days
  after the upgrade is confirmed good, then delete every copy.

## Restore for real

Restore into a **new, empty volume**. Verify the backup first. A restored backup
does not lower the
[release floor](production.md#install-order): run a release that the floor still
allows.

1. Stop everything that uses the database, the host-context-controller first
   because it can start the GFS controllers again. Write down the replica counts
   before you do: later steps need them.

   ```bash
   export KCTX=<kube-context> NS=control-plane BACKUP=<backup directory>
   kubectl --context "$KCTX" -n "$NS" get deployment host-context-controller \
     control-api workflow-recipes trace-maintenance-worker
   kubectl --context "$KCTX" -n gfs get deployment gfsc-writer gfsc-reader
   kubectl --context "$KCTX" -n "$NS" scale --replicas=0 deployment/host-context-controller
   kubectl --context "$KCTX" -n "$NS" scale --replicas=0 \
     deployment/control-api deployment/workflow-recipes deployment/trace-maintenance-worker
   kubectl --context "$KCTX" -n gfs scale --replicas=0 \
     deployment/gfsc-writer deployment/gfsc-reader
   ```

2. Give `control-postgres` an empty volume and keep the old one until the restore
   is confirmed. Set the old PersistentVolume's reclaim policy to `Retain`
   before you delete its claim. Then apply your overlay again, scale back to 0
   whatever it started from step 1, and wait for `control-postgres` to be ready.
   It starts with the superuser from its Secret and an empty database.

3. Restore the roles first, then the database.

   ```bash
   pg() {
     kubectl --context "$KCTX" -n "$NS" exec -i deployment/control-postgres -- sh -c "$1"
   }

   # Must print 0. Anything else is not an empty volume: stop.
   pg 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT count(*) FROM pg_tables WHERE schemaname = '\''public'\''"'

   # One error is expected: the superuser already exists. Stop on any other.
   pg 'psql -U "$POSTGRES_USER" -d postgres -f -' <"$BACKUP/roles.sql"

   # The dump creates the database with its grants and settings.
   pg 'dropdb -U "$POSTGRES_USER" --maintenance-db=postgres "$POSTGRES_DB"'
   pg 'pg_restore -U "$POSTGRES_USER" -d postgres --create --exit-on-error' <"$BACKUP/database.dump"
   ```

4. If the release that is deployed is newer than the backup, meaning it has
   migrations after the manifest's `newest_migration`, apply them now with
   [`run-control-api-db-migration.sh`](../../deploy/scripts/run-control-api-db-migration.sh).
   Without this, control-api does not start (`missing migrations`). The script
   applies only what is missing, so run it if you are not sure. Read the
   [upgrade notes](releases-and-upgrades.md#upgrade-notes) of the releases in
   between.

   ```bash
   CONTEXT="$KCTX" ALLOWED_CONTEXTS="$KCTX" \
     deploy/scripts/run-control-api-db-migration.sh --overlay <your-overlay>
   ```

   It needs what an upgrade needs: the overlay that is deployed, `ruby`, `crane`
   access to the image registry for the release-floor check, the restored roles
   (step 3) and the existing Secrets. It runs as the database superuser, so it
   does not need the role passwords, and the services stay stopped.

5. Set the role passwords again from the existing Secrets with
   [`provision-control-api-runtime-roles.sh`](../../deploy/scripts/provision-control-api-runtime-roles.sh),
   then start control-api and wait until it is ready.

   ```bash
   CONTEXT="$KCTX" ALLOWED_CONTEXTS="$KCTX" \
     deploy/scripts/provision-control-api-runtime-roles.sh
   kubectl --context "$KCTX" -n "$NS" scale --replicas=<count> deployment/control-api
   kubectl --context "$KCTX" -n "$NS" rollout status deployment/control-api --timeout=180s
   ```

   For a tenant, also set `PG_HOST`, `PG_DATABASE` and `PG_SUPERUSER` to the
   values the tenant uses; the defaults are those of the `control-plane`
   namespace.

6. If you use the Global File System, mark its two roles `NOLOGIN`, **scale
   both controllers back up**, and let
   [`provision-gfs-db.sh`](../../deploy/scripts/provision-gfs-db.sh) restore
   their login from the existing Secrets. It tests the login from the
   control-api pod, so step 5 comes first. See
   [GFS credential lifecycle](gfs-permission-store.md).

   Do not run the script while a controller is at 0 replicas: it stops with
   `no live ... pod exists for credential proof` and leaves the Secret in
   `rollout-running`, which it then refuses to touch without
   `GFS_RECOVER_ABANDONED_STATE=true`. Do not wait for the controllers to become
   ready first: they cannot until their login is restored.

   ```bash
   pg 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER ROLE gfs_controller NOLOGIN" -c "ALTER ROLE gfs_controller_reader NOLOGIN"'
   kubectl --context "$KCTX" -n gfs scale --replicas=<count> deployment/gfsc-writer
   kubectl --context "$KCTX" -n gfs scale --replicas=<count> deployment/gfsc-reader
   GFS_RESTORE_ACTIVE_NOLOGIN=true CONTEXT="$KCTX" deploy/scripts/provision-gfs-db.sh stage-writer
   GFS_RESTORE_ACTIVE_NOLOGIN=true CONTEXT="$KCTX" deploy/scripts/provision-gfs-db.sh stage-reader
   ```

7. Start the other services with their earlier replica counts, the
   host-context-controller last, and check that you can sign in.
