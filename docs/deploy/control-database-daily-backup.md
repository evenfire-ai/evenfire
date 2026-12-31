# Daily backup of the control database

A restore returns the database to the moment of the backup, so everything that
came after it is lost. An account that was retired since is active again, and an
old password works again. A daily backup keeps that gap to about a day.

This repository contains no backup job. It has the
[backup and restore scripts](control-database-backup.md), and this page says what
a job of your own has to do with them.

## What the job does

- Once a day, run `deploy/scripts/backup-control-postgres.sh`.
- Copy the result to a storage place where the job can only add. It must not be
  able to change or delete what is there, so that a broken or misused job cannot
  destroy earlier backups.
- Keep every backup for 30 days. The storage place deletes the old ones, not the
  job.
- Put the identity keys of the release floor next to each dump, with the command
  under [What the backup does not cover](control-database-backup.md#what-the-backup-does-not-cover).

A separate check reads the storage place and fails when the newest backup is
older than 26 hours, or less than half the size of the one before it. Run it
apart from the job, so that it also notices a job that no longer runs.

The job does not prove that a backup restores. Run
`verify-backup-control-postgres.sh` on a stored copy from time to time, and keep
storage and access as the [guide](control-database-backup.md#storage-access-and-retention)
says.

## Keep the logs

control-api logs each change of an account's rights as one line with the event
`account_authority_changed`: the action, the id of the account, who made the
change and the time. It has no address and no name. Keep the logs of control-api
outside the database, and at least as long as the backups.
A line with the action `database_restore` has no account: a restored database was made
safe again.

The line is written after the change is committed. The lines are not a complete
record: not every way of changing an account writes one, and a process that stops
right after the commit leaves none.

A line with `"outcome":"unknown"` means that the connection to the database was lost
while the change was committed. The first setup, the recovery of an administrator and
an accepted administrator invitation write it. Look in the database whether the change
is there. The commands for a restored database and for the recovery write their lines to
your terminal, and not to the logs of the cluster. Keep them in the same place.

## After a restore

Do step 1 between steps 4 and 5 of the
[restore](control-database-backup.md#restore-for-real), while every service is still
stopped, and steps 2 to 4 in its step 7, before `workflow-recipes` starts. If the provider
of an external database has restored it, stop the services before with step 1 of the
restore, and add `--external-database` to the commands here and in its steps 5 to 7. The
Secret for it is in [Migrate an external
database](production.md#migrate-an-external-database).

1. **Make the database safe.** Everything that has ended since the backup is open again in
   it: a session, an invitation, a link to reset a password, a workflow run. One command
   ends all of it, with unified accounts and without. The migration (step 4 of the
   restore) comes first: the command refuses a database that it has not reached.

   Enter why you do this. The reason goes into the audit log, so it must not contain a
   secret:

   ```bash
   REASON='<reason, 1 to 500 characters>'
   ```

   ```bash
   deploy/scripts/run-control-api-owner-command.sh \
     --context "${KCTX:?set it as in step 1 of the restore}" --command prepare-reopen \
     --reason "${REASON:?}" --list
   ```

   **It asks before it deletes workflow runs.** It lists the runs of this installation that
   have not ended. They would go on with their old rights, although the restored database
   shows them as `Canceled`. A run that was started after the backup is in this list too. It
   never deletes a recipe, nor a run of a second installation in the cluster: it looks only
   in the namespace that `workflow-recipes` uses, which is `sandbox-recipes` unless its
   setting `CLERUM_SANDBOX_NAMESPACE` names another. A deleted run stays in the cluster until `workflow-recipes` runs again,
   which then removes the rest of it, such as its Secrets. What it has already written to the
   output volume of its recipe stays there. If the recipe has `workloads`, their pods come
   back until then. The deletion has still worked: nothing uses these pods any more.

   **Compare the administrators and members that it lists with what you remember.** `--list`
   shows their names and addresses, only in a terminal. Do not copy them into a ticket.
   Without `--list` you get only the numbers.

   **Keep the line with `database_restore`** that it writes to your terminal where you keep
   the logs of control-api.

   When it does not end well, it says why. Run the same command again as soon as the reason
   is gone, also when nobody knows whether it worked. That does no harm: it ends only what
   came since.

   | Reason                | What to do                                                                                                                      |
   | --------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
   | `connections_open`    | Somebody is connected. Stop it and wait until its pods are gone: a service that has no connection now can open one later        |
   | `schema_not_current`  | The migrations are not those of this image. Do step 4 of the restore                                                            |
   | `deployment_mismatch` | **Stop: this is the database of another installation.** Do not repeat the command with another id                               |
   | `record_missing`      | The record of the accounts is gone. Restore another backup                                                                      |
   | `record_inconsistent` | The record of the accounts does not fit together. Restore another backup                                                        |
   | `busy`, `timed_out`   | Something held a table for too long. If nobody is connected, it was usually the autovacuum of PostgreSQL: run the command again |

   **If it says that the backup is older than the release floor,** the backup is from before
   the [switch to unified accounts](unified-accounts.md), or from before the first setup.
   The release floor outlives a restore, and still says that unified accounts administer, or
   names a receipt that this database does not have. Then control-api would let no
   administrator in, and a first setup would answer `authority_unverifiable`. This puts it
   back:

   ```bash
   deploy/scripts/run-control-api-owner-command.sh \
     --context "${KCTX:?set it as in step 1 of the restore}" --command prepare-reactivation
   ```

   It asks the database first, and changes nothing when unified accounts administer in it.
   It shows the id of the installation that it takes out of the release floor. Keep it: you
   need it if you [go back to the old volume](control-database-backup.md#go-back-to-the-old-volume).
   **Nobody changes the release floor by hand.** `requiredCapabilities` stays, so an older
   release is still refused.

   **Delete the schedules of recipes that are gone.** A recipe that was deleted after the
   backup has its schedule back, and at each of its times it would get a run that stays
   `Pending`. This lists the schedules, with `pg` from step 1 of the restore:

   ```bash
   pg 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT recipe_namespace, recipe_name FROM workflow_schedules ORDER BY 1, 2"' </dev/null
   ```

   This lists the recipes that exist:

   ```bash
   kubectl --context "${KCTX:?}" get workflowrecipes.clerum.io -A
   ```

   Delete each schedule that has none:

   ```bash
   SCHEDULE_NS='<namespace>' SCHEDULE='<recipe>'
   ```

   ```bash
   echo "DELETE FROM workflow_schedules WHERE recipe_namespace = :'ns' AND recipe_name = :'recipe'" |
     pg "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -v ns=${SCHEDULE_NS:?} -v recipe=${SCHEDULE:?}"
   ```

   It worked when it says `DELETE 1`.

   **Then wait.** `start` in step 5 of the restore starts control-api only when one hour and
   five minutes have passed since the services were stopped. The command cannot end the
   tokens of hosts, recipes and runs, nor the cookie of a remote desktop: they are valid
   until they expire. Opening access later is not enough, because control-api exchanges a
   token that is still valid for a new one as soon as it runs, even one that was used after
   the backup. If you raised one of these settings, the script waits for the longest of them
   plus five minutes. If it says that it cannot read one, wait longer yourself:

   | Setting                               | Default      | Token                                    |
   | ------------------------------------- | ------------ | ---------------------------------------- |
   | `WORKFLOW_APPROVAL_REFRESH_TTL_SEC`   | 3600 s       | Hosts, recipes and runs, to renew theirs |
   | `CONTROL_API_GFS_TOKEN_TTL_SECONDS`   | 3600 s       | Files, for hosts, recipes and runs       |
   | `RPC_PROXY_DESKTOP_COOKIE_MAX_AGE_MS` | 3,600,000 ms | Remote desktop of a person               |

   If somebody has started a service by hand before that time was over, begin again with
   `--command stop`, and then with this step: the wait begins again too.

   What you will notice afterwards:
   - Everybody signs in again. Open invitations and links to reset a password are gone:
     send new ones.
   - A run can say `Canceled` although it finished after the backup.
   - A schedule goes on with its next time. The times that it missed are not caught up.
   - A connector, or a subscription of a model provider, may have to be connected again. The
     backup can have a sign-in that its provider has replaced since.
   - Before the switch to unified accounts, what you decided when you
     [settled the administrators](identity-migration.md#settle-the-administrators-first)
     no longer counts. Do it again, or the switch refuses with `manifest_not_ready`.

   What the command does **not** bring back or end:
   - Rights that were taken away after the backup: that is steps 2 to 4. `start` asks for
     them before it starts `workflow-recipes`.
   - Signing keys, and accounts at the providers of connectors. If you changed or
     revoked one after the backup, do it again.
   - The tokens of hosts, recipes and runs, and the cookie of a remote desktop. That is
     what the wait is for.

2. Find the lines with `account_authority_changed` that are later than the
   backup. `taken_at` in its `manifest.txt` is when the run ended, but the
   database is as it was when the run started. So begin 30 minutes before
   `taken_at`, the longest a run lasts unless you raised its limit.
3. Go through them in order, and repeat or reject each change by hand. A line can
   come from someone whose rights you no longer trust.
4. Repeat what has no such line, as far as you know it: removed members and revoked
   access.
