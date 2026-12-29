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
   and reads back what the next block relies on. Run it in the directory where
   you will keep the saved claim.

   ```bash
   OLD_DISK_KEPT=no
   CLAIM_SAVED=no
   kubectl --context "$KCTX" -n "$NS" scale --replicas=0 deployment/control-postgres
   kubectl --context "$KCTX" -n "$NS" wait --for=delete pod -l app=control-postgres --timeout=180s

   CLAIM_JSON=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o json) || CLAIM_JSON=
   DELETING=
   OLD_PV=
   if [ -n "$CLAIM_JSON" ]; then
     DELETING=$(printf '%s' "$CLAIM_JSON" | ruby -rjson -e 'c = JSON.parse(STDIN.read); print c.dig("metadata", "deletionTimestamp").to_s')
     OLD_PV=$(printf '%s' "$CLAIM_JSON" | ruby -rjson -e 'c = JSON.parse(STDIN.read); print c.dig("spec", "volumeName").to_s')
   fi
   SAVED_PV=
   [ -s control-postgres-old-volume.txt ] && SAVED_PV=$(cat control-postgres-old-volume.txt)

   if [ -z "$CLAIM_JSON" ]; then
     echo "STOP: claim control-postgres-data is missing. Keep control-postgres-claim.json and use the recovery steps below."
     ls -l control-postgres-claim.json control-postgres-old-volume.txt
   elif [ -n "$DELETING" ]; then
     echo "STOP: claim control-postgres-data is still Terminating. Keep the saved files and use the recovery steps below."
     ls -l control-postgres-claim.json control-postgres-old-volume.txt
   elif [ -n "$SAVED_PV" ] && [ "$OLD_PV" != "$SAVED_PV" ]; then
     echo "STOP: this claim is not volume $SAVED_PV, which was saved earlier. Keep the saved files and use the recovery steps below."
     ls -l control-postgres-claim.json control-postgres-old-volume.txt
   else
     kubectl --context "$KCTX" patch pv "$OLD_PV" \
       -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'

     # A claim with the same settings and no volume, saved before the delete.
     # Write a second file first: a redirect truncates its target at once, so a
     # failed read must not open control-postgres-claim.json.
     if printf '%s\n' "$CLAIM_JSON" | ruby -rjson -e '
       c = JSON.parse(STDIN.read)
       puts JSON.generate("apiVersion" => "v1", "kind" => "PersistentVolumeClaim",
         "metadata" => c["metadata"].slice("name", "namespace", "labels"),
         "spec" => c["spec"].slice("accessModes", "resources", "storageClassName", "volumeMode"))
     ' >control-postgres-claim.json.new && [ -s control-postgres-claim.json.new ]; then
       mv control-postgres-claim.json.new control-postgres-claim.json
       CLAIM_SAVED=yes
     else
       rm -f control-postgres-claim.json.new
     fi

     POLICY=$(kubectl --context "$KCTX" get pv "$OLD_PV" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}')
     if [ -n "$OLD_PV" ] && [ "$POLICY" = Retain ] && [ "$CLAIM_SAVED" = yes ] &&
       [ -s control-postgres-claim.json ]; then
       printf '%s\n' "$OLD_PV" >control-postgres-old-volume.txt
       OLD_DISK_KEPT=yes
       echo "OK: volume $OLD_PV will be kept. Write its name down."
     else
       echo "STOP: deleting the claim could destroy the only copy. Volume: '$OLD_PV', reclaim policy: '$POLICY'"
       ls -l control-postgres-claim.json control-postgres-claim.json.new control-postgres-old-volume.txt
     fi
   fi
   ```

   Go on only when the last line starts with `OK`. The check requires a claim
   file written by this run. After `STOP` while the original claim is still
   there, repair what the errors above it name and run the block again. After
   `STOP` because the claim is missing, Terminating, or bound to another volume,
   use the recovery steps below. The next block deletes the old claim. It does
   nothing in a shell where the check did not pass, or when it is run a second
   time, which would delete the new claim:

   ```bash
   [ "$OLD_DISK_KEPT" = yes ] && OLD_DISK_KEPT=no &&
     kubectl --context "$KCTX" -n "$NS" delete pvc control-postgres-data &&
     kubectl --context "$KCTX" create -f control-postgres-claim.json &&
     kubectl --context "$KCTX" -n "$NS" scale --replicas=1 deployment/control-postgres &&
     kubectl --context "$KCTX" -n "$NS" rollout status deployment/control-postgres --timeout=300s
   ```

   If that block stops, read the claim and stay in the directory that holds the
   saved files. The second block already set `OLD_DISK_KEPT` to `no`, and a new
   shell never had it, so running that block again does nothing.

   ```bash
   kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data
   ls -l control-postgres-claim.json control-postgres-old-volume.txt
   ```

   The claim is still Terminating. Wait until it is gone. A pod that still uses
   it keeps it in that state. Then follow the steps for a missing claim.

   ```bash
   kubectl --context "$KCTX" -n "$NS" get pods -l app=control-postgres
   kubectl --context "$KCTX" -n "$NS" wait --for=delete pvc/control-postgres-data --timeout=180s
   ```

   The claim is gone. The saved claim file must still name
   `control-postgres-data`. The old volume must still exist with reclaim policy
   `Retain`. Then create the new claim and start Postgres. These commands
   replace the second block.

   ```bash
   ruby -rjson -e 'c = JSON.parse(File.read("control-postgres-claim.json"));
     abort("saved claim is not control-postgres-data") unless c.dig("metadata", "name") == "control-postgres-data"'
   OLD_PV=$(cat control-postgres-old-volume.txt)
   kubectl --context "$KCTX" get pv "$OLD_PV" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}{"\n"}'
   kubectl --context "$KCTX" create -f control-postgres-claim.json
   kubectl --context "$KCTX" -n "$NS" scale --replicas=1 deployment/control-postgres
   kubectl --context "$KCTX" -n "$NS" rollout status deployment/control-postgres --timeout=300s
   ```

   The new claim exists, and scale-up or the rollout failed. Leave that claim
   in place. Start Postgres and wait for the rollout. If the claim stays
   `Pending`, read its events and repair the volume before you try the rollout
   again.

   ```bash
   kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data
   kubectl --context "$KCTX" -n "$NS" describe pvc control-postgres-data
   kubectl --context "$KCTX" -n "$NS" scale --replicas=1 deployment/control-postgres
   kubectl --context "$KCTX" -n "$NS" rollout status deployment/control-postgres --timeout=300s
   ```

   If the saved claim file is missing or empty, stop. The retained volume is
   then the remaining copy of the old disk.

   Postgres starts with the superuser from its Secret and an empty database.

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

7. Start `workflow-recipes` and `trace-maintenance-worker` with their earlier
   replica counts, then the host-context-controller. Check that you can sign in,
   repeat the removals, password changes and revocations made after the backup,
   and only then open access again. Delete the old volume when the restore is
   confirmed.
