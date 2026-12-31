# Control database backup and restore

`control-postgres` has no replication and no scheduled backup job. These two
scripts take a backup on demand and prove that it restores. Run both before an
upgrade that changes the database schema. For a job of your own that takes one
every day, see [daily backup](control-database-daily-backup.md).

A backup holds account data, password hashes and other sensitive rows. **Access
to a backup equals access to all accounts.**

## What you need

- `kubectl` with access to `exec` into `deployment/control-postgres`.
- `jq`, to save the release floor.
- Docker on the machine that verifies the backup, with free disk for a second
  copy of the database. The check runs the `postgres:16-alpine` that Docker has
  locally, so the server must be Postgres 16. The script pulls it only when there is
  none. A local image that is older than the server can fail on a good backup: the
  error then says so and names the `docker pull` that helps.
- For a [real restore](#restore-for-real) also `ruby`, `python3`, `openssl` and
  [`crane`](https://github.com/google/go-containerregistry/tree/main/cmd/crane)
  with read access to your image registry, and the right to scale the Deployments
  and to change persistent volumes and their claims. The script that stops and starts
  the services also has to list Deployments and pods in all namespaces, and to read
  the Deployment `rpc-proxy` and its ConfigMap in the namespace `rpc-proxy`. Look
  before you begin whether you may do all of this: the script notices some of it only
  when everything is stopped.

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
removes the container and its volume. It refuses a Docker daemon on another
machine, for example one that `DOCKER_HOST` or `minikube docker-env` selects,
because the restored copy holds account data. If the database does not restore, the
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
  backup is older than that schema, nothing refuses an older release.

  A deployment with unified accounts also has `identityAuthority`,
  `deploymentId` and `identityReceiptId` in it. Without them control-api closes
  administration on the restored database. So keep all keys of the ConfigMap
  next to the backup. The second command names the keys that the first one
  saved. Without a ConfigMap the file is empty and no key is named. If `kubectl`
  fails, no file is written: run the command again.

  ```bash
  FLOOR=$(kubectl --context <kube-context> -n control-plane get configmap control-api-release-floor \
    --ignore-not-found -o json) &&
    printf '%s' "$FLOOR" |
    jq -c '{apiVersion, kind, metadata: (.metadata | {name, namespace}), data}' \
      >"$BACKUP/release-floor.json"
  jq -r '.data // {} | keys[]' "$BACKUP/release-floor.json"
  ```

  If the second command named a key, create the floor in the new cluster before
  the first deploy. With an empty file there is nothing to create:

  ```bash
  kubectl --context <new-context> create -f "$BACKUP/release-floor.json"
  ```

  With `identityAuthority` recorded, the migration script refuses an empty
  database (`authority_unverifiable`), so restore the database before you run it.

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

> **Rehearsed on a local cluster only**, from zsh and bash 5: steps 1 to 7 with an empty
> volume in a place of its own, and with backups from before and after the
> [switch to unified accounts](unified-accounts.md). Step 2 also with a claim that was being
> deleted, with a claim that was gone, and on storage that gives the old directory again.
> Nobody waited for the time that step 5 asks for: the rehearsal set the time of the stop
> back. **Not rehearsed:** the storage of a cloud provider, an external database, bash 3.2
> on a cluster, a backup that is older than the release that is deployed, a Global File
> System in another namespace than `gfs`, and steps 2 to 4 of
> [After a restore](control-database-daily-backup.md#after-a-restore). Treat the steps as a
> plan there until a restore drill confirms them.

A restore returns the database to the moment of the backup:

- Members removed and passwords changed **after** the backup are valid again. Keep a
  list of them and repeat them before you open access. A command after step 4 ends all
  sessions, open invitations and workflow runs.
- Global File System metadata is then older than the files on the volumes. Files
  written after the backup are not listed, and removed ones can reappear in
  listings without their content.
- With unified accounts, a backup from before the
  [first setup](production.md#first-setup-with-unified-accounts) opens the setup again,
  and whoever comes first becomes the administrator. Do the setup again before you open
  access.
- A backup from before the [switch to unified accounts](unified-accounts.md) brings the old
  administrator accounts back.

This covers the `control-plane` namespace only. Restore into a **new, empty
volume**. Verify the backup first. A restored backup does not lower the
[release floor](production.md#install-order): run a release that the floor still
allows.

**This is not a way back to the previous release.** Migrations only go forward, and
nothing undoes them. After an upgrade has migrated the database, going back to the
previous release means that its older images run on the newer schema. That is
supported only where the [upgrade notes](releases-and-upgrades.md#upgrade-notes) of the
newer release describe a rollback, and never below a recorded release floor. Restoring
the backup from before the upgrade, to run the previous release on it, is not
supported: step 4 migrates the restored database to the release that is deployed.
Repair the newer release instead, or restore the backup under it.

Run every block from the root of the checkout of the release that is deployed:
later steps use its scripts. Step 2 writes `control-postgres-claim.json` into that
directory. It holds no secret; do not commit it.

If the restore cannot be finished, [go back to the old
volume](#go-back-to-the-old-volume).

1. Close your ingress or tunnel, so that users cannot reach the platform, and stop
   automatic deploys: a deploy during the restore starts the services again and
   migrates the empty database.

   Set the target and define `pg`, which runs a command in the Postgres pod. In every
   new terminal, go to the root of the checkout and do both again:

   ```bash
   export KCTX='<kube-context>' NS=control-plane BACKUP='<backup directory>'
   ```

   ```bash
   pg() {
     kubectl --context "${KCTX:?set it as in step 1}" -n "${NS:?set it as in step 1}" \
       exec -i deployment/control-postgres -- sh -c "$1"
   }
   ```

   Then stop everything that uses the database. The script writes down in the cluster how
   many replicas each service had and when it was stopped, because the later steps need
   both:

   ```bash
   deploy/scripts/run-control-api-owner-command.sh \
     --context "${KCTX:?set it as in step 1}" --command stop
   ```

   Go on when it says `Everything that uses the database is stopped`. After an error,
   repair what it names and run it again. If somebody has stopped control-api before, only
   they know the replica counts: the script then says how to name them.

2. Give `control-postgres` an empty volume and keep the old one. `Retain` keeps the
   old disk when its claim goes. Set it first, while Postgres still runs: a claim
   that somebody already deleted goes as soon as no pod uses it, and without `Retain`
   its disk goes with it. This block changes nothing else. (Paste the blocks of this
   step one at a time, with their outer braces.)

   ```bash
   {
     : "${KCTX:?set it as in step 1}" "${NS:?set it as in step 1}"
     OLD_DISK_KEPT=no
     CLAIM_FREE=no
     POLICY=unknown
     VOLUME=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o jsonpath='{.spec.volumeName}')
     [ -n "$VOLUME" ] &&
       kubectl --context "$KCTX" patch pv "$VOLUME" \
         -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}' &&
       POLICY=$(kubectl --context "$KCTX" get pv "$VOLUME" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}')
     if [ "$POLICY" = Retain ]; then
       OLD_PV=$VOLUME
       OLD_DISK_KEPT="yes $KCTX/$NS"
       echo "OK: volume $OLD_PV will be kept. Write its name down."
     else
       echo "STOP: Postgres must keep running. Volume: '$VOLUME', reclaim policy: '$POLICY'"
     fi
   }
   ```

   Go on only when the last line starts with `OK`. If you run this step more than
   once, the name from the first time stays the one of your old database. After
   `STOP`, repair what the errors above it name and run the block again. If the error
   is that the claim was not found, go on with **If the claim is gone** further down in
   this step.

   The next block saves a claim with the same settings and no volume in
   `control-postgres-claim.json`, and then stops Postgres, because a claim that a pod
   still uses is not deleted. It does nothing in a shell where the first block did not
   end with `OK`, when `KCTX` or `NS` has changed since then, or when the claim is no
   longer the old one:

   ```bash
   {
     CLAIM_FREE=no
     [ "$OLD_DISK_KEPT" = "yes $KCTX/$NS" ] &&
       kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o json | ruby -rjson -e '
       c = JSON.parse(STDIN.read)
       abort("not the old claim") unless c["spec"]["volumeName"] == ARGV[0]
       c["metadata"] = c["metadata"].slice("name", "namespace", "labels")
       c["spec"] = c["spec"].slice("accessModes", "resources", "storageClassName", "volumeMode")
       c.delete("status"); puts c.to_json
       ' "$OLD_PV" >claim.new && mv -f claim.new control-postgres-claim.json &&
       kubectl --context "$KCTX" -n "$NS" scale --replicas=0 deployment/control-postgres && {
       kubectl --context "$KCTX" -n "$NS" wait --for=delete pod -l app=control-postgres --timeout=180s
       PODS=$(kubectl --context "$KCTX" -n "$NS" get pods -l app=control-postgres -o name) &&
         [ -z "$PODS" ] && CLAIM_FREE="yes $KCTX/$NS"
     }
     [ "$CLAIM_FREE" = no ] && echo "STOP: see above." || echo "OK: Postgres stopped."
   }
   ```

   Go on only after `OK`. After `STOP`, repair what the errors name and run this block
   again. If the error is that the claim was not found, it was already being deleted
   and is gone now. Its volume is kept: go on with **If the claim is gone** further
   down in this step.

   The next block deletes the old claim and creates the new one. If the old claim was
   already being deleted, it only creates the new one. It does nothing in a shell
   where the block before did not end with `OK`, when `KCTX` or `NS` has changed since
   then, or when it is run a second time, which would delete the new claim:

   ```bash
   [ "$CLAIM_FREE" = "yes $KCTX/$NS" ] && CLAIM_FREE=no &&
     kubectl --context "$KCTX" -n "$NS" delete pvc control-postgres-data --ignore-not-found &&
     kubectl --context "$KCTX" create -f control-postgres-claim.json &&
     kubectl --context "$KCTX" -n "$NS" scale --replicas=1 deployment/control-postgres &&
     kubectl --context "$KCTX" -n "$NS" rollout status deployment/control-postgres --timeout=300s
   ```

   If it stops before `successfully rolled out`, do not delete the claim again, and do
   not start this step again unless the output below says so: the first block would
   take the new claim for the old one. Run this block instead. It deletes nothing,
   creates the claim only when there is none, and can be run more than once. In a new
   shell, first set `KCTX` and `NS` as in step 1 and `OLD_PV` to the volume name you
   wrote down, and go to the directory with `control-postgres-claim.json`.

   ```bash
   {
     NEW_CLAIM=no
     CLAIM=$(kubectl --context "${KCTX:?}" -n "${NS:?}" get pvc control-postgres-data --ignore-not-found \
       -o jsonpath='volume={.spec.volumeName} deleting={.metadata.deletionTimestamp}') || CLAIM="not readable"
     [ -n "$OLD_PV" ] || CLAIM="not known: OLD_PV is not set"
     case "$CLAIM" in
       "") echo "The old claim is gone: creating the new one."
         kubectl --context "$KCTX" create -f control-postgres-claim.json && NEW_CLAIM=yes ;;
       "volume=$OLD_PV deleting=")
         echo "STOP: the old claim is there and not being deleted. Run this step again from its first block." ;;
       *" deleting=")
         NEW_CLAIM=yes; echo "The new claim is there: $CLAIM" ;;
       *) echo "STOP: nothing was changed. Claim: $CLAIM" ;;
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

   **If the claim is gone**, create it from the overlay that is deployed. Do this only
   after step 1: control-api must not run against the empty database. The label selects
   only the claim, the Deployment and the Service of `control-postgres`, so everything
   that step 1 stopped stays stopped. An old volume that still exists stays untouched,
   because the new claim gets its own.

   ```bash
   kubectl --context "${KCTX:?set it as in step 1}" apply -k '<your-overlay>' -l app=control-postgres &&
     kubectl --context "$KCTX" -n "${NS:?set it as in step 1}" \
       rollout status deployment/control-postgres --timeout=300s
   ```

   After `successfully rolled out`, on every way through this step, **check where the
   new volume is stored**. Some storage names the place after the namespace and the
   claim, which are the same as before, so the new volume can be the old directory
   again. Storage that uses directories on a node, such as minikube's `standard`, may
   do this. This block changes nothing:

   ```bash
   {
     : "${KCTX:?set it as in step 1}" "${NS:?set it as in step 1}"
     CLAIM_FREE=no OWN_PLACE=no
     PV=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o jsonpath='{.spec.volumeName}')
     kubectl --context "$KCTX" get pv -o json | ruby -rjson -e '
     place = lambda do |v|
       s = v["spec"]
       skip = s["local"] ? %w[capacity claimRef] : %w[capacity claimRef nodeAffinity]
       s.dig("csi", "volumeHandle") || s.select { |k, x| x.is_a?(Hash) && skip.include?(k) == false }
     end
     used, others = JSON.parse(STDIN.read)["items"].partition { |v| v["metadata"]["name"] == ARGV[0] }
     abort("the volume of the claim is not known") if used.empty? || place[used[0]].empty?
     same = others.select { |v| place[v] == place[used[0]] }.map { |v| v["metadata"]["name"] }
     abort("SAME PLACE as #{same.join(" ")}") if same.any?
     ' "$PV" && OWN_PLACE="yes $KCTX/$NS/$PV"
     [ "$OWN_PLACE" = no ] && echo "STOP: volume $PV" || echo "OK: volume $PV has its own place."
   }
   ```

   Go on with step 3 only after `OK`. Postgres then runs on an empty database, with
   the superuser from its Secret. The block cannot see that two volumes are the same
   directory of a network file share: if your storage gives every claim one fixed
   directory, treat it as `SAME PLACE`.

   `SAME PLACE` before `STOP` means that the new volume is the old directory, so this
   guide cannot restore on this storage. Nothing is lost: Postgres runs on your old
   database. Do not do step 3. Delete neither the claim nor any of the volumes that the
   block names, now or later: that can delete the directory they share. The new volume
   usually has the policy `Delete`. The next block sets `Retain` on it, so that your database
   stays even if somebody deletes the claim:

   ```bash
   {
     : "${KCTX:?set it as in step 1}" "${NS:?set it as in step 1}"
     POLICY=unknown
     PV=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o jsonpath='{.spec.volumeName}')
     [ -n "$PV" ] &&
       kubectl --context "$KCTX" patch pv "$PV" -p '{"spec": {"persistentVolumeReclaimPolicy": "Retain"}}' &&
       POLICY=$(kubectl --context "$KCTX" get pv "$PV" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}')
     [ "$POLICY" = Retain ] && echo "OK: volume $PV will be kept." ||
       echo "STOP: volume '$PV', reclaim policy: '$POLICY'"
   }
   ```

   After `STOP`, repair what the errors name and run it again. After `OK`, start the
   platform again with step 6 of [Go back to the old volume](#go-back-to-the-old-volume).

   **On a local cluster only**, you can still restore on such storage, with a volume that
   you create by hand. Give it a `hostPath` in a new, empty directory that the node keeps
   across restarts, the storage class, size and access mode of the claim, the policy
   `Retain`, and a `claimRef` with the namespace and the name of the claim. Then begin
   step 2 again from its first block: the new claim gets this volume. Do not do this on a
   cluster with more than one node, because the directory is only on one of them.

   After any other `STOP` of the place check, repair what the errors name and run that
   block again. If that does not help, begin step 2 again from its first block.

3. Restore the roles first, then the database. The first block refuses a volume that
   has any tables. It labels an empty one with `clerum.io/seen-empty`: the block that
   deletes a kept volume needs that. One error is expected from the roles, because the
   superuser already exists: the block leaves that one out and shows every other. `OK`
   needs the line `roles-complete`, which comes only after the last role. Paste the block
   alone, with its outer braces, as in step 2:

   ```bash
   {
     : "${KCTX:?}" "${NS:?}"
     ERRORS= PV=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o jsonpath='{.spec.volumeName}')
     TABLES=$(pg 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "SELECT count(*) FROM pg_stat_user_tables"' </dev/null)
     if [ "${ROLES_RESTORED#* }" = "$KCTX/$NS/$PV" ]; then echo "OK: already restored."
     elif [ "${PV:+$TABLES}" = 0 ] && kubectl --context "$KCTX" label pv "$PV" clerum.io/seen-empty=yes --overwrite &&
       ERRORS=$({ cat "$BACKUP/roles.sql" && printf '\n\\warn roles-complete\n'; } |
         pg 'psql -Xq -v VERBOSITY=terse -U "$POSTGRES_USER" -d postgres 2>&1 >/dev/null' |
         grep -Ev '^(NOTICE|WARNING):|^$' | grep -Fxv "ERROR:  role \"$(sed -n 's/^superuser=//p' "$BACKUP/manifest.txt")\" already exists") &&
       [ "$ERRORS" = roles-complete ]; then
       ROLES_RESTORED="yes $KCTX/$NS/$PV"
       echo "OK: roles restored."
     else
       echo "STOP: roles NOT restored. Volume $PV, tables: $TABLES. $ERRORS"
     fi
   }
   ```

   Go on only after `OK`. If you paste the block again on the same volume, it only says
   that they are already restored, and changes nothing. After `STOP`, repair what the
   errors name and run the block again. If it stops because there are tables or other
   roles, or no database at all, the volume is not empty. Look at its name in the line:
   - It is the old volume, or a try before this one has used it: give Postgres an empty
     volume again, with step 2 from its first block, and repeat this step.
   - It is a new volume that no try has used: it is the old directory under another name.
     Do not begin step 2 again. Go on as after `SAME PLACE` in step 2, and never delete a
     volume of this claim.

   Every volume is kept. If you cannot repair it, [go back to the old
   volume](#go-back-to-the-old-volume).

   The dump creates the database with its grants and settings. This block does
   nothing unless the block before ended with `OK` in this shell and Postgres still has
   the same volume. It never touches the old one. `OK` needs a last line from the pod,
   so a connection that breaks is not taken for a complete restore. The errors of
   `pg_restore` can quote rows with personal data, so they do not go to the terminal but
   to `restore-error.log` in the backup directory, readable by you only (mode 600):

   ```bash
   {
     : "${KCTX:?}" "${NS:?}" "${BACKUP:?set it as in step 1}"
     LOG=$BACKUP/restore-error.log; rm -f "$LOG"
     PV=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o jsonpath='{.spec.volumeName}')
     if [ "$ROLES_RESTORED" = "compared $KCTX/$NS/$PV" ]; then
       echo "OK: already restored and compared."
     elif DB_RESTORED=no && [ "$ROLES_RESTORED" = "yes $KCTX/$NS/$PV" ] && [ "$PV" != "$OLD_PV" ] &&
       pg 'dropdb --if-exists -U "$POSTGRES_USER" --maintenance-db=postgres "$POSTGRES_DB"' </dev/null &&
       (umask 077 && pg 'pg_restore -U "$POSTGRES_USER" -d postgres --create --exit-on-error && echo restore-complete' \
         <"$BACKUP/database.dump" 2>"$LOG") | grep -xq restore-complete; then
       DB_RESTORED=$ROLES_RESTORED; rm -f "$LOG"; echo "OK: the database is restored."
     else
       [ -s "$LOG" ] && echo "Errors: $LOG"
       echo "STOP: the database is NOT restored. Do not go on to step 4. Volume $PV, roles restored: ${ROLES_RESTORED:-no}"
     fi
   }
   ```

   After `STOP`, read the errors above it and, if the line before it names the file,
   `restore-error.log`. It is as sensitive as the backup: do not paste it into a ticket,
   and delete it when you are done. Repair what the errors name and run this block
   again, also when there are no errors. It removes what the failed try left. Only if
   its line does not end with `roles restored: yes` and the name of this volume, run the
   block before it. If it keeps stopping, begin step 2 again from its first block. After
   `OK`, compare the database with the manifest, before step 4 changes it:

   ```bash
   {
     : "${KCTX:?set it as in step 1}" "${NS:?set it as in step 1}"
     PV=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o jsonpath='{.spec.volumeName}')
     KEYS='^(newest_migration|users_rows|control_admin_users_rows|schema_migrations_rows)='
     WANTED=$(grep -E "$KEYS" "$BACKUP/manifest.txt" | sort)
     FOUND=$(bash -c '. deploy/scripts/lib/control-db-backup.sh && printf "%s\n" "$FACTS_SQL"' |
       pg 'psql -XAtq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' | sort)
     if [ -z "$WANTED" ] || [ -z "$FOUND" ]; then
       echo "STOP: not read. Is this the root of the checkout?"
     elif [ "$FOUND" != "$WANTED" ]; then
       printf 'STOP: they differ.\nManifest:\n%s\nDatabase:\n%s\n' "$WANTED" "$FOUND"
     elif [ "$DB_RESTORED" != "yes $KCTX/$NS/$PV" ]; then
       echo "STOP: they match, but the block before did not end with OK."
     else
       ROLES_RESTORED="compared $KCTX/$NS/$PV"
       echo "OK: the database matches the manifest."
     fi
   }
   ```

   Go on only after `OK`. From then on the two blocks before this one only say `OK` when
   you paste them again: the first restores no roles, and the second cannot drop the
   database. After `STOP: not read`, repair what the errors name and run this block
   again. After any other `STOP`, run the block before it. If the database still
   differs, [go back to the old volume](#go-back-to-the-old-volume).

4. If the release that is deployed is newer than the backup, meaning it has
   migrations after the manifest's `newest_migration`, apply them now with
   [`run-control-api-db-migration.sh`](../../deploy/scripts/run-control-api-db-migration.sh).
   Without this, control-api does not start (`missing migrations`). The script
   applies only what is missing, so run it if you are not sure. Read the
   [upgrade notes](releases-and-upgrades.md#upgrade-notes) of the releases in
   between.

   ```bash
   CONTEXT="${KCTX:?set it as in step 1}" ALLOWED_CONTEXTS="$KCTX" \
     deploy/scripts/run-control-api-db-migration.sh --overlay '<your-overlay>'
   ```

   It needs what an upgrade needs: the overlay that is deployed, `ruby`, `crane`
   access to the image registry for the release-floor check, the restored roles
   (step 3) and the existing Secrets. On a minikube profile that builds its own
   images, put `CONTROL_API_IMAGE_LABEL_SOURCE=docker` in front of the command, so
   that the check reads them there. The script runs as the database superuser, so it
   does not need the role passwords, and the services stay stopped.

   It worked when the output has `Migration job completed successfully` and `echo $?`,
   typed right after it, prints `0`. The last line, which begins with
   `Runtime role Secrets must contain connection-string`, is not an error: step 5 takes
   care of that.

   **Now make the database safe**, while everything is still stopped: do step 1 of
   [After a restore](control-database-daily-backup.md#after-a-restore). Everything that
   ended after the backup is open again until then. The script then says when
   control-api may start.

5. Set the role passwords again from the existing Secrets with
   [`provision-control-api-runtime-roles.sh`](../../deploy/scripts/provision-control-api-runtime-roles.sh):

   ```bash
   CONTEXT="${KCTX:?set it as in step 1}" ALLOWED_CONTEXTS="$KCTX" \
     deploy/scripts/provision-control-api-runtime-roles.sh
   ```

   **Only if you use the Global File System**, prepare the login of its two roles too. Step
   6 gives it back. Its namespace is `gfs`, unless the setting
   `CONTEXT_MAPPER_GFS_NAMESPACE` of host-context-controller names another. Then type
   `export GFS_NS='<namespace>'` before you go on.

   Mark both roles `NOLOGIN`. The script of step 6 gives a login back only while the Secret
   of the role says `ready`, so the block looks at both first:

   ```bash
   {
     : "${KCTX:?}" "${NS:?}"
     STATES=$(for secret in gfs-controller-db gfs-controller-reader-db; do
       printf '%s ' "$(kubectl --context "$KCTX" -n "${GFS_NS:-gfs}" get secret "$secret" -o jsonpath='{.metadata.annotations.clerum\.io/gfs-dsn-state}')"
     done)
     [ "$STATES" = "ready ready " ] &&
       pg 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "ALTER ROLE gfs_controller NOLOGIN" -c "ALTER ROLE gfs_controller_reader NOLOGIN"' </dev/null &&
       echo OK || echo "STOP: the Secrets say: $STATES"
   }
   ```

   After `OK`, go on with `start` below. After `STOP` with an error, repair what it
   names and run the block again. After `STOP` without an error, a Secret is not `ready`:
   an earlier run of the script was interrupted, for example in a restore before this
   one, and nothing was changed. Give both roles the password that their Secret has
   instead. The `SET` in this block keeps the passwords out of the server log when a
   statement fails. The script of step 6 then goes on from there:

   ```bash
   {
     : "${KCTX:?}" "${NS:?}"
     (
       . deploy/scripts/lib/gfs-dsn-probe.sh
       SQL='SET log_min_error_statement = panic;'
       for role in gfs_controller:gfs-controller-db gfs_controller_reader:gfs-controller-reader-db; do
         PASSWORD=$(kubectl --context "$KCTX" -n "${GFS_NS:-gfs}" get secret "${role#*:}" -o jsonpath='{.data.connection-string}' | base64 -d | gfs_dsn_password) ||
           { echo "No valid connection string in ${role#*:}"; exit 1; }
         SQL="$SQL ALTER ROLE ${role%%:*} LOGIN PASSWORD '$PASSWORD';"
       done
       printf '%s' "$SQL" | pg 'psql -Xq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -'
     ) && echo OK || echo "STOP: see above."
   }
   ```

   After `OK`, go on with `start`.

   **Start the services**, in a terminal that stays open:

   ```bash
   deploy/scripts/run-control-api-owner-command.sh \
     --context "${KCTX:?set it as in step 1}" --command start
   ```

   It starts control-api not sooner than one hour and five minutes after the stop, or tokens
   from before are exchanged for new ones: [how long, and
   why](control-database-daily-backup.md#after-a-restore). Before that it only says when the
   time is over. Then it asks whether every way in is still closed, and starts control-api.
   It asks once for step 6, if you use the Global File System, and once for step 7. When it
   ends before the last step, run it again.

6. Only when `start` asks for it: let
   [`provision-gfs-db.sh`](../../deploy/scripts/provision-gfs-db.sh) restore the login of
   the two roles of the Global File System from the existing Secrets, in another terminal.
   It tests the login from the control-api pod, and it needs a pod of each controller, so
   `start` has started them before it asks. They become ready only now. If their namespace
   is not `gfs`, type `export GFS_NS='<namespace>'` in this terminal too, see step 5. See
   [GFS credential lifecycle](gfs-permission-store.md).

   ```bash
   GFS_RESTORE_ACTIVE_NOLOGIN=true GFS_RECOVER_ABANDONED_STATE=true \
     CONTEXT="${KCTX:?set it as in step 1}" deploy/scripts/provision-gfs-db.sh stage-writer &&
     GFS_RESTORE_ACTIVE_NOLOGIN=true GFS_RECOVER_ABANDONED_STATE=true \
       CONTEXT="$KCTX" deploy/scripts/provision-gfs-db.sh stage-reader
   ```

   It is done when it prints `Mode stage-reader completed`. If it stops before that, for
   example because a rollout took too long, repair what it names and run **only this last
   block** again. It goes on with the rollout that was interrupted. If it says
   `authentication rejected`, the roles do not have the passwords of the Secrets: run the
   block of step 5 that gives them these passwords, then this one again. Then answer `yes`.

7. When `start` asks for it, check that you can sign in, and do steps 2 to 4 of
   [After a restore](control-database-daily-backup.md#after-a-restore) now. Workflow runs
   start again with `workflow-recipes`, and must not have rights that were taken away
   after the backup. Until you open access, this is a way to Control UI, in another
   terminal:

   ```bash
   kubectl --context "${KCTX:?set it as in step 1}" -n "${NS:?set it as in step 1}" \
     port-forward --address 127.0.0.1 service/control-ui 13080:3000
   ```

   Go on only after it prints `Forwarding from 127.0.0.1:13080`: otherwise another program
   may have this port, and would get your password. Open that address in a browser.

   Then answer `yes`. The script starts the other services with their earlier replica
   counts, the host-context-controller last. At its end it shows a command that deletes the
   `mcp-host` pods of recipes: run it. These pods have lost their access and still look
   healthy, and `workflow-recipes` makes new ones.

   Only then open access and turn automatic deploys on again.
   When the restore is confirmed, [delete the old volume](#delete-a-kept-volume).

### Go back to the old volume

> **Rehearsed on a local cluster only**, also with a new terminal in the middle. The
> limits are the same as [for the restore](#restore-for-real).

Use this when the restore cannot be finished. It puts Postgres back on the volume
from before the restore. The new volume is kept too: what was written after the
restore is only there.

1. If you have started a service since, stop everything again with the last block of
   step 1. This lists the volumes of the claim and changes nothing:

   ```bash
   kubectl --context "${KCTX:?set it as in step 1}" get pv --sort-by=.metadata.creationTimestamp \
     -o custom-columns=NAME:.metadata.name,CREATED:.metadata.creationTimestamp,STATUS:.status.phase,NS:.spec.claimRef.namespace,CLAIM:.spec.claimRef.name |
     grep -E "^NAME|  *${NS:?set it as in step 1}  *control-postgres-data *$"
   ```

   The old volume has the name you wrote down in step 2. If you ran step 2 more than
   once, it is the name from the first time. It is `Released`. If you have tried to go
   back before, it can also be `Available` or already `Bound`: go on all the same. If you
   cannot tell which one it is, stop here: so far nothing has changed.

   ```bash
   GO_BACK_PV='<name of the old volume>'
   ```

2. The new claim has to ask for the size that the first one asked for. The volume can be
   larger than that, and a claim that asks for more than your overlay makes a later
   apply of the overlay fail. Step 2 of the restore saved the first claim, so run this in
   the same directory. It must show a size, for example `5Gi`:

   ```bash
   GO_BACK_SIZE=$(ruby -rjson -e 'puts JSON.parse(File.read(ARGV[0])).dig("spec", "resources", "requests", "storage")' \
     control-postgres-claim.json); echo "Size: '$GO_BACK_SIZE'"
   ```

   If the file is not there, because the claim was already gone in step 2, take the size
   from `control-postgres-data` in your overlay: `GO_BACK_SIZE='<size>'`.

   The next block checks the old volume and writes a claim for it into
   `control-postgres-old-claim.json`. It changes nothing in the cluster:

   ```bash
   {
     : "${KCTX:?}" "${NS:?}" "${GO_BACK_PV:?set it first}" "${GO_BACK_SIZE:?set it first}"
     GO_BACK=no
     kubectl --context "$KCTX" get pv "$GO_BACK_PV" -o json | ruby -rjson -e '
     s = JSON.parse(STDIN.read)["spec"]
     owner = (s["claimRef"] || {}).slice("namespace", "name")
     abort("not a volume of this claim") if owner.values != [ARGV[0], "control-postgres-data"]
     abort("its policy is not Retain") if s["persistentVolumeReclaimPolicy"] != "Retain"
     puts({ apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: owner.merge(labels: { app: "control-postgres" }),
       spec: { accessModes: s["accessModes"], volumeMode: s["volumeMode"], volumeName: ARGV[1], storageClassName: s["storageClassName"].to_s, resources: { requests: { storage: ARGV[2] } } } }.to_json)
     ' "$NS" "$GO_BACK_PV" "$GO_BACK_SIZE" >old.new && mv -f old.new control-postgres-old-claim.json && GO_BACK="yes $KCTX/$NS/$GO_BACK_PV"
     [ "$GO_BACK" = no ] && echo "STOP: see above." || echo "OK: $GO_BACK_PV"
   }
   ```

   Go on only after `OK`. After `STOP`, here or in the next two blocks, repair what the
   errors name and start again from this block.

3. This block keeps the new volume, stops Postgres and deletes the new claim. It
   deletes no volume, and it leaves a claim that already names the old volume alone:

   ```bash
   {
     NEW_GONE=no CLAIM=unknown
     [ "$GO_BACK" = "yes $KCTX/$NS/$GO_BACK_PV" ] &&
       CLAIM=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data --ignore-not-found -o jsonpath='{.status.phase} {.spec.volumeName}') || CLAIM=unknown
     PV=${CLAIM#* }
     if [ "$PV" = "$GO_BACK_PV" ]; then
       NEW_GONE=$GO_BACK
     elif [ "$CLAIM" != unknown ] &&
       { [ -z "$PV" ] || kubectl --context "$KCTX" patch pv "$PV" -p '{"spec": {"persistentVolumeReclaimPolicy": "Retain"}}'; } &&
       kubectl --context "$KCTX" -n "$NS" scale --replicas=0 deployment/control-postgres; then
       kubectl --context "$KCTX" -n "$NS" wait --for=delete pod -l app=control-postgres --timeout=180s
       PODS=$(kubectl --context "$KCTX" -n "$NS" get pods -l app=control-postgres -o name) && [ -z "$PODS" ] &&
         kubectl --context "$KCTX" -n "$NS" delete pvc/control-postgres-data --ignore-not-found &&
         NEW_GONE=$GO_BACK
     fi
     [ "$NEW_GONE" = no ] && echo "STOP: see above." || echo OK
   }
   ```

4. The old volume still names the claim that is gone, by its id, so a new claim stays
   `Pending`. This block creates the saved claim, removes that id, and starts Postgres
   only when the claim has the old volume. The claim comes first: without it, any later
   claim of this name would get the old volume.

   ```bash
   {
     : "${KCTX:?}" "${NS:?}"
     CLAIM=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data --ignore-not-found -o jsonpath='{.status.phase} {.spec.volumeName}')
     if [ "$NEW_GONE" = "yes $KCTX/$NS/$GO_BACK_PV" ]; then
       [ -z "$CLAIM" ] && kubectl --context "$KCTX" create -f control-postgres-old-claim.json &&
         CLAIM="Pending $GO_BACK_PV"
       [ "$CLAIM" = "Pending $GO_BACK_PV" ] &&
         kubectl --context "$KCTX" patch pv "$GO_BACK_PV" -p '{"spec": {"claimRef": {"uid": null}}}' &&
         kubectl --context "$KCTX" -n "$NS" wait pvc/control-postgres-data --for=jsonpath='{.status.phase}'=Bound --timeout=2m && CLAIM="Bound $GO_BACK_PV"
     fi
     [ "$CLAIM" = "Bound $GO_BACK_PV" ] &&
       kubectl --context "$KCTX" -n "$NS" scale --replicas=1 deployment/control-postgres &&
       kubectl --context "$KCTX" -n "$NS" rollout status deployment/control-postgres --timeout=5m &&
       echo "OK: Postgres runs on $GO_BACK_PV." || echo "STOP: the claim is '$CLAIM'."
   }
   ```

   `STOP` with `Bound` and the name of the old volume means that the volume is right,
   but Postgres is not running on it yet. Repair what the errors name, and the end of
   `kubectl --context "$KCTX" -n "$NS" describe pod -l app=control-postgres`, and run
   this block once more. Only if it stops the same way and nothing names a cause that you
   can repair, the database is broken: start no service, and begin step 2 of the restore
   again from its first block.

5. After `OK`, look at the database before you start anything:

   ```bash
   pg 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT max(version) AS newest_migration, (SELECT count(*) FROM users) AS users FROM schema_migrations"' </dev/null
   ```

   It worked when this shows the newest migration and the number of users that the
   platform had before the restore. The manifest of the backup has both from a little
   earlier, as `newest_migration` and `users_rows`. If it shows an error or numbers that
   do not fit, start no service. Compare the name in the `OK` with the name you wrote
   down in step 2. If it is another volume, begin again with step 1 of this section. If
   it is the same, run the command once more. If it shows the same again, the database is
   broken: begin step 2 of the restore again. All volumes are kept.

6. Start the platform with the old database:

   ```bash
   deploy/scripts/run-control-api-owner-command.sh \
     --context "${KCTX:?set it as in step 1}" --command start --old-database
   ```

   It does not wait and ends nothing, because the old database still has every change.
   - If control-api does not become ready, run the first block of step 5 of the restore, and
     then this one again.
   - If it says that the release floor names no deployment, the restore has taken the id of
     the installation out of it. Name the id, and the script writes it back before it starts
     anything. This ends nothing either:

     ```bash
     DEPLOYMENT='<id of the installation>'
     ```

     ```bash
     deploy/scripts/run-control-api-owner-command.sh \
       --context "${KCTX:?set it as in step 1}" --command start --old-database \
       --deployment "${DEPLOYMENT:?}"
     ```

     `prepare-reactivation` has shown this id in the restore. It is also the `deploymentId`
     in the `release-floor.json` that you [keep next to a
     backup](#what-the-backup-does-not-cover) from after the switch. Do not copy the one that
     the script now shows for the database: only an id from another place proves that this is
     not the database of another installation.

   - If you use the Global File System, and the restore had come as far as step 6, run the
     block of step 6 afterwards: the Secrets may have newer passwords than the old database.

   The volume that is left over is now the new one.

### Delete a kept volume

Each run of step 2 keeps a volume, and so does going back. It holds account data and
password hashes. With `Retain`, `kubectl delete pv` alone would leave the disk behind,
so let the cluster delete both. **This cannot be undone.** Do it for each volume that
the list in [Go back to the old volume](#go-back-to-the-old-volume) shows as
`Released`, and only when you are sure that you do not need it any more.

**Some storage gives every claim the same directory.** Deleting the volume that is left
over then deletes the database that you use. The block below refuses this: it needs the
`OK` of the last block of step 2, so run that one again first, in the same terminal. It
also needs the label from step 3 on the newer one of the two volumes, and says `never
seen empty` without it. Only when your storage provider shows that the two are different
places, put the label on yourself, with `kubectl --context "$KCTX" label pv`, and run the
block again.

```bash
DELETE_PV='<name of the volume to delete>'
```

```bash
{
  : "${KCTX:?}" "${NS:?}" "${DELETE_PV:?set it first}"
  PV=$(kubectl --context "$KCTX" -n "$NS" get pvc control-postgres-data -o jsonpath='{.spec.volumeName}')
  kubectl --context "$KCTX" get pv "$PV" "$DELETE_PV" -o json | ruby -rjson -e '
    used, old = JSON.parse(STDIN.read)["items"]
    puts "Its disk: #{old["spec"].slice("csi", "hostPath", "local", "nfs")}"
    claim = old["spec"]["claimRef"].values_at("namespace", "name")
    abort("not a Released volume of this claim") if [old["status"]["phase"], *claim] != ["Released", ARGV[0], "control-postgres-data"]
    newer = [used, old].map { |v| v["metadata"] }.max_by { |m| m["creationTimestamp"] }
    abort("never seen empty: #{newer["name"]}") if newer.dig("labels", "clerum.io/seen-empty") != "yes"
  ' "$NS" && [ "$OWN_PLACE" = "yes $KCTX/$NS/$PV" ] &&
    kubectl --context "$KCTX" patch pv "$DELETE_PV" -p '{"spec": {"persistentVolumeReclaimPolicy": "Delete"}}' ||
    echo "STOP: nothing was changed. Own place: $OWN_PLACE"
}
```

It worked when the list no longer shows the volume. If it stays there as `Failed`,
delete the disk that the block printed at your storage provider. If it printed none,
`kubectl --context "$KCTX" get pv "$DELETE_PV" -o yaml` shows where it is. Then delete
the volume:

```bash
{
  : "${KCTX:?set it as in step 1}" "${DELETE_PV:?set it first}"
  PHASE=$(kubectl --context "$KCTX" get pv "$DELETE_PV" -o jsonpath='{.status.phase}')
  [ "$PHASE" = Failed ] && kubectl --context "$KCTX" delete pv "$DELETE_PV" || echo "STOP: nothing deleted: '$PHASE'"
}
```
