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

- **Run no deploy and no migration during a backup.** It holds table locks until
  it ends, and a migration that cannot get a lock fails.
- **Pick a quiet period.** The dump runs inside the `control-postgres` pod and
  shares its CPU limit. In one test a 329 MB database took 46 seconds.
- **A run is limited to 30 minutes.** After that it stops and leaves no backup.
  If a connection is lost, its database sessions end within the same limit. A
  larger database can raise it with `CONTROL_DB_BACKUP_LIMIT_SECONDS`.

The second script restores the roles and then the database into a container with
no network and no published port, compares the result with the manifest, and
removes the container and its volume. If the database does not restore, the
Postgres error is kept in `restore-error.log` inside the backup directory,
because it can quote account data. If the script is killed so that it cannot
clean up, look for a `control-db-verify-*` container and remove it with
`docker rm -f -v <name>`.

## A tenant deployment

A tenant runs the same Deployment in its own namespace. Backup and verification
work for a tenant; only the context and the namespace change. A real restore of a
tenant is not described yet: the steps below are for the `control-plane`
namespace only.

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
- **The release floor**, the ConfigMap `control-api-release-floor`. It names what
  every later release must have, and a restore into the same cluster leaves it
  alone. A new cluster has none. If the backup already holds the newer schema,
  the [release floor check](production.md#install-order) still refuses an older
  release there, and the next migration run records the floor again. If the
  backup is older than that schema, nothing refuses an older release. Keep the
  recorded value next to the backup (it prints nothing when none is recorded):

  ```bash
  kubectl --context <kube-context> -n control-plane get configmap control-api-release-floor \
    --ignore-not-found -o jsonpath='{.data.requiredCapabilities}'
  ```

  In the new cluster, create it before the first deploy:

  ```bash
  kubectl --context <new-context> -n control-plane create configmap control-api-release-floor \
    --from-literal=requiredCapabilities=<recorded value>
  ```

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

> **Not rehearsed yet.** These steps have not been run against a cluster. Only
> the database commands of step 3 were run, against local containers. Treat the
> rest as a plan until a restore drill confirms it.

A restore returns the database to the moment of the backup:

- Members removed, passwords changed and sessions revoked **after** the backup
  are valid again. Keep a list of them and repeat them before you open access.
- Global File System metadata is then older than the files on the volumes. Files
  written after the backup are not listed, and removed ones can reappear in
  listings without their content.

This covers the `control-plane` namespace only. Restore into a **new, empty
volume**. Verify the backup first. A restored backup does not lower the
[release floor](production.md#install-order): run a release that the floor still
allows.

1. Close your ingress or tunnel, so that users cannot reach the platform. Then
   stop everything that uses the database, the host-context-controller first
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

2. Give `control-postgres` an empty volume and keep the old one. Stop Postgres
   first: a claim that a pod still uses is never deleted. `Retain` keeps the old
   disk when its claim goes. This block deletes nothing: it prepares the change
   and reads back what the next block relies on.

   ```bash
   OLD_DISK_KEPT=no
   kubectl --context "$KCTX" -n "$NS" scale --replicas=0 deployment/control-postgres
   kubectl --context "$KCTX" -n "$NS" wait --for=delete pod -l app=control-postgres --timeout=180s

   OLD_PV=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o jsonpath='{.spec.volumeName}')
   kubectl --context "$KCTX" patch pv "$OLD_PV" \
     -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'

   # A claim with the same settings and no volume, saved before the delete.
   kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o json | ruby -rjson -e '
     c = JSON.parse(STDIN.read)
     puts JSON.generate("apiVersion" => "v1", "kind" => "PersistentVolumeClaim",
       "metadata" => c["metadata"].slice("name", "namespace", "labels"),
       "spec" => c["spec"].slice("accessModes", "resources", "storageClassName", "volumeMode"))
   ' >control-postgres-claim.json

   POLICY=$(kubectl --context "$KCTX" get pv "$OLD_PV" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}')
   if [ -n "$OLD_PV" ] && [ "$POLICY" = Retain ] && [ -s control-postgres-claim.json ]; then
     OLD_DISK_KEPT=yes
     echo "OK: volume $OLD_PV will be kept. Write its name down."
   else
     echo "STOP: deleting the claim could destroy the only copy. Volume: '$OLD_PV', reclaim policy: '$POLICY'"
     ls -l control-postgres-claim.json
   fi
   ```

   Go on only when the last line starts with `OK`. After `STOP`, repair what the
   errors above it name and run the block again. The next block deletes the old
   claim. It does nothing in a shell where the check did not pass, or when it is
   run a second time, which would delete the new claim:

   ```bash
   [ "$OLD_DISK_KEPT" = yes ] && OLD_DISK_KEPT=no &&
     kubectl --context "$KCTX" -n "$NS" delete pvc control-postgres-data &&
     kubectl --context "$KCTX" create -f control-postgres-claim.json &&
     kubectl --context "$KCTX" -n "$NS" scale --replicas=1 deployment/control-postgres &&
     kubectl --context "$KCTX" -n "$NS" rollout status deployment/control-postgres --timeout=300s
   ```

   If it stops before `successfully rolled out`, do not delete the claim again,
   and do not run the first block of this step again unless the output below says
   so: it would overwrite `control-postgres-claim.json`. Run this block instead. It
   deletes nothing, creates the claim only when there is none, and can be run more
   than once. In a new shell, first set `KCTX` and `NS` as in step 1 and `OLD_PV` to
   the volume name you wrote down, and go to the directory with
   `control-postgres-claim.json`. (The outer braces make the shell read the whole
   block before it runs anything. Copy them too.)

   ```bash
   {
     NEW_CLAIM=no
     CLAIM=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data --ignore-not-found \
       -o jsonpath='volume={.spec.volumeName} deleting={.metadata.deletionTimestamp}') || CLAIM="not readable"
     [ -n "$OLD_PV" ] || CLAIM="not known, because OLD_PV is not set"
     case "$CLAIM" in
       "")
         echo "The old claim is gone and there is no new one: creating it."
         kubectl --context "$KCTX" create -f control-postgres-claim.json && NEW_CLAIM=yes ;;
       "volume=$OLD_PV deleting=")
         echo "STOP: the old claim is still there and is not being deleted. Run this step again from its first block." ;;
       *" deleting=")
         echo "The new claim is there: $CLAIM"
         NEW_CLAIM=yes ;;
       *)
         echo "STOP: nothing was changed. Claim: $CLAIM" ;;
     esac
     [ "$NEW_CLAIM" = yes ] &&
       kubectl --context "$KCTX" -n "$NS" scale --replicas=1 deployment/control-postgres &&
       kubectl --context "$KCTX" -n "$NS" rollout status deployment/control-postgres --timeout=300s
   }
   ```

   - `deleting=` with a time: the claim goes when no pod uses it any more. Check
     that `kubectl --context "$KCTX" -n "$NS" get pods -l app=control-postgres`
     lists none, then run the block again.
   - The claim is there but the rollout does not finish: read the events at the end
     of `kubectl --context "$KCTX" -n "$NS" describe pod -l app=control-postgres`,
     repair what they name, then run the block again.

   Postgres starts with the superuser from its Secret and an empty database.

3. Restore the roles first, then the database. This must print 0. Anything else is
   not an empty volume: stop.

   ```bash
   pg() {
     kubectl --context "$KCTX" -n "$NS" exec -i deployment/control-postgres -- sh -c "$1"
   }

   pg 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT count(*) FROM pg_tables WHERE schemaname = '\''public'\''"' </dev/null
   ```

   One error is expected from the roles, because the superuser already exists. This
   block leaves that one out and shows every other. Copy the outer braces too, as
   above:

   ```bash
   {
     ROLES_RESTORED=no
     ROLES_RAN=yes
     SUPERUSER=$(sed -n 's/^superuser=//p' "$BACKUP/manifest.txt")
     ROLE_OUTPUT=$(pg 'psql -Xq -v VERBOSITY=terse -U "$POSTGRES_USER" -d postgres -f - 2>&1 >/dev/null' \
       <"$BACKUP/roles.sql") || ROLES_RAN=no
     ROLE_ERRORS=$(printf '%s\n' "$ROLE_OUTPUT" | sed 's/^psql:<stdin>:[0-9]*: //' |
       grep -Ev '^(NOTICE|WARNING):|^$' | grep -Fxv "ERROR:  role \"$SUPERUSER\" already exists")
     if [ "$ROLES_RAN" = yes ] && [ -n "$SUPERUSER" ] && [ -z "$ROLE_ERRORS" ]; then
       ROLES_RESTORED=yes
       echo "OK: the roles are restored."
     else
       echo "STOP: the roles are not restored, and the database is NOT restored. Errors, here or above:"
       printf '%s\n' "$ROLE_ERRORS"
     fi
   }
   ```

   Go on only after `OK`. After `STOP`, repair what the errors name and run the block
   again. If it then stops because other roles already exist, the first try created
   them: give Postgres an empty volume again, with step 2 from its first block, and
   repeat this step. The volume of the failed try is kept too.

   The dump creates the database with its grants and settings. This block does
   nothing in a shell where the roles were not restored:

   ```bash
   if [ "$ROLES_RESTORED" = yes ] &&
     pg 'dropdb --if-exists -U "$POSTGRES_USER" --maintenance-db=postgres "$POSTGRES_DB"' </dev/null &&
     pg 'pg_restore -U "$POSTGRES_USER" -d postgres --create --exit-on-error' <"$BACKUP/database.dump"; then
     echo "OK: the database is restored."
   else
     echo "STOP: the database is NOT restored. Do not go on to step 4."
   fi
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
   pg 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER ROLE gfs_controller NOLOGIN" -c "ALTER ROLE gfs_controller_reader NOLOGIN"' </dev/null
   kubectl --context "$KCTX" -n gfs scale --replicas=<count> deployment/gfsc-writer
   kubectl --context "$KCTX" -n gfs scale --replicas=<count> deployment/gfsc-reader
   GFS_RESTORE_ACTIVE_NOLOGIN=true CONTEXT="$KCTX" deploy/scripts/provision-gfs-db.sh stage-writer
   GFS_RESTORE_ACTIVE_NOLOGIN=true CONTEXT="$KCTX" deploy/scripts/provision-gfs-db.sh stage-reader
   ```

7. Start `workflow-recipes` and `trace-maintenance-worker` with their earlier
   replica counts, then the host-context-controller. Check that you can sign in,
   repeat the removals, password changes and revocations made after the backup,
   and only then open access again. Delete the old volume when the restore is
   confirmed.
