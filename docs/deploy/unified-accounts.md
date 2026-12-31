# Switch to unified accounts

An installation from before unified accounts has two kinds of accounts: administrators,
who sign in to Control UI with a username, and members. With unified accounts there are
only members, and an administrator is a member who may administer. Whoever runs the
installation makes this switch, once, with one command. An installation that
[began with unified accounts](production.md#first-setup-with-unified-accounts) has
nothing to switch.

This page is for everybody who runs Evenfire themselves. It needs your cluster, your
backup and the checkout of your release, and nothing from anybody else. Only with a
connection to a plugin registry there is somebody to talk to, the people who run it.

> **Rehearsed on a local cluster only**, with the database in the cluster: the upgrade, the
> switch, a switch that was interrupted, and a restore of backups from before and after it.
> **Not rehearsed:** a connection to a [plugin registry](#the-plugin-registry), so neither
> the disconnecting nor the connecting again, a real identity provider, and a database
> outside of the cluster. Treat this page as a plan there.

## What to know before you decide

- **Only a backup leads back.** The switch cannot be undone. A backup from right before it
  brings the old accounts back, and everything that people did afterwards is lost.
- **Nobody can work meanwhile.** Every way in is closed from step 3 of the script until you
  have signed in at the end. That is as long as a backup and its check take, and then about
  half an hour at most: up to 5 minutes to stop the services, a few minutes for the switch,
  and up to 10 minutes to start them. In the rehearsal all of it took about one minute, but
  with a tiny database, everything on one computer, the images already there, and every
  question answered at once. Yours takes longer. Workflow runs that are under way can fail,
  so let them end before.
- **An older release can no longer be deployed**, from step 2 of the script on. This stays
  so when you give up the switch.
- **A connection to a plugin registry has to end before.** You connect again afterwards, as
  a new organization with another name. See [The plugin registry](#the-plugin-registry).

Afterwards:

- Administrators sign in to Control UI with the e-mail address and the password of their
  member account. Their username does not count any more, and everybody who
  administers signs in again.
- control-api checks the passwords of administrators and members one after the other, about
  one in 8 seconds. When several people sign in at once, the page tells some of them to try
  again in a few seconds.
- Open invitations of administrators, their links to reset a password or to confirm an
  address, and some older reset links of members are gone. Send new ones. Invitations of
  members stay valid.
- An administrator whose link to a Desktop operator was entered by hand loses this link,
  and links again.

## Prepare

This can take days, and people work as always. Do it in this order.

1. **Upgrade first, in the ordinary way.** The switch needs a release whose images of
   control-api, gfs-controller and workflow-recipes have the capability
   `identity-canonical`. From an older release, do the [upgrade](production.md#upgrades)
   as always, let people work with it, and only then go on here. The upgrade itself
   switches nothing.

   If your overlay replaces the Deployment of control-api, take over the volume
   `release-floor` and its mount from the base. Without them the script does nothing.

   This shows what an image can do. Ask it for each of the three:

   ```bash
   IMAGE='<image>'
   crane config --platform linux/amd64 "${IMAGE:?}" |
     jq -r '.config.Labels["ai.evenfire.capabilities"] // "no capability"'
   ```

   The images may come from an image registry of your own, and may have a digest in place
   of a tag. An image that you copy or build yourself has to keep this label.

   The image of gfs-controller is the setting `CONTEXT_MAPPER_GFSC_IMAGE` of
   host-context-controller. The switch needs it also without a Global File System. If it is
   missing, set it to the image of this release and roll it out now. The script reads only a
   plain `value` in the Deployment, not one that comes from a ConfigMap or a Secret.

   If the cluster has a second installation, the script leaves the Global File System of
   that one alone. The setting `CONTEXT_MAPPER_GFS_NAMESPACE` of each
   host-context-controller says to whom one belongs, and when that is not clear, the script
   refuses before it stops anything.

2. **Your computer** needs `kubectl`, `ruby`, `curl` and `jq`, and
   [`crane`](https://github.com/google/go-containerregistry/tree/main/cmd/crane) with read
   access to your image registry. If that wants a sign-in, `crane auth login <host>` does
   it once. The check of a backup needs Docker, and
   [free disk for a second copy of the database](control-database-backup.md). Try a backup
   and its check now: in the switch everybody waits for them.

3. **Settle the administrators.** An administrator lets control-api look at every old
   account, and says for each one which member it is. Do
   [Who does what](identity-migration.md#who-does-what) and
   [Settle the administrators first](identity-migration.md#settle-the-administrators-first).
   Every administrator needs an e-mail address.

4. **[Prepare the facts](identity-migration.md#prepare-the-facts)** for the attestation:
   what somebody has checked about this installation, such as that a backup can be
   restored.

5. **If members sign in through an identity provider,** such as Okta or Entra, register a
   second redirect address there now. After the switch Control UI offers administrators the
   same sign-in by itself, and without this address the provider refuses it. Add it to the
   application that you have, beside the address of Profile UI:

   ```text
   https://<address of Control UI>/api/oidc/callback
   ```

   The first part is `CONTROL_API_CONTROL_UI_BASE_URL` of control-api. This is needed when
   `CONTROL_API_OIDC_MEMBER_SIGN_IN` is `enabled` and that setting is an `https` address with
   a DNS name and without a path. An address that only your own network reaches counts too.
   With `http`, an IP address, a name without a dot, or one that ends in `.local`,
   `.localhost` or `.internal`, Control UI does not offer it, and there is nothing to
   register. If the provider lets only assigned people in, assign the administrators too. See
   [Administrators of Control UI](../../control-api/README.md#administrators-of-control-ui).

   Every administrator can also sign in with the password of the member account, whatever
   the provider does.

6. **Find out what changes your cluster by itself**, and how to pause it: a GitOps
   controller, an autoscaler, a deploy pipeline. The script stops services and writes to
   the release floor, the ConfigMap `control-api-release-floor` in `control-plane`. Something
   that starts the services again ends the switch before it is made. Something that sets the
   release floor back afterwards locks every administrator out. So if one of these tools
   manages this ConfigMap, take it out of the tool, for good.

7. **If the database is outside of the cluster,** find out how you back it up and restore
   it. The script cannot do either, and only this backup leads back from the switch. Create
   the Secret `control-api-postgres-owner` as in step 1 of
   [Migrate an external database](production.md#migrate-an-external-database), and add
   `--external-database` to every command of the script on this page.

8. Go to the root of the checkout of the release that is deployed, and say what the
   command needs. No text here may have a credential or an address: they stay in the
   database for ever. The file of `ATTESTATION` does not have to be there yet.

   ```bash
   KCTX='<kube-context>'
   LOGIN='<username of an administrator>'
   ATTESTATION='<path of attestation.json>'
   APPROVED_BY='<who decides about this switch>'
   ```

   ```bash
   HANDOVER=not_applicable
   HANDOVER_REFERENCE='<where it is recorded>'
   ```

   `HANDOVER` is about an installation that somebody was about to get handed over: with
   `settled` this is finished, with `not_applicable` there was nothing like that.

9. **If the installation is connected to a plugin registry,** first
   [rehearse with the connection](#before-you-disconnect), and only then
   [disconnect](#disconnect). Not earlier, because it cannot be taken back.

10. Build the file `attestation.json` as
    [Write and send it](identity-migration.md#write-and-send-it) says, **without a
    connection**. Do not send it: the script does that. The file stays right as long as
    nobody changes an account of an administrator, or a decision about one. `floorState` can
    stay as it is, although the script adds to the release floor.

## The plugin registry

Only for an installation that is connected to a plugin registry, such as
`registry.evenfire.ai`. Control UI shows it under **Marketplace → Connect**. The switch is
refused while there is a connection, so you end it before, and connect again afterwards.

> **The organization of today does not come back.** Its name stays taken, and nobody can
> reach it from here any more. To connect again makes a new organization with another name.

Between disconnecting and connecting again, installed plugins keep running, and keep
pulling their images with the earlier key. Nothing whose image is on the registry can be
installed or upgraded in that time.

### Before you disconnect

Find out whether anything else is against the switch. Run the command from
[Rehearse](#rehearse) now, while the installation is still connected. It needs no
attestation yet, asks for no password, and stops and changes nothing. It checks the
database, the images, the release floor, the ways in and the addresses of the members.

**Go on only when it says that `registry_connected` is the only thing against the switch.**
It ends with an error also then, because the connection is still there. Repair everything
else that it names first, and run it again. Only the ways in stay open for now: people go on
working until the switch.

It does not look at the administrators and the attestation. So look at
[the manifest](identity-migration.md#what-the-manifest-says) too. Two blockers are normal as
long as the installation is connected and nobody has attested: `NO_CURRENT_ATTESTATION` and
`REGISTRY_EVIDENCE_UNVERIFIED`. They need no evidence from the people who run the registry.
**Settle every other one before you disconnect.**

### Disconnect

1. **Has anybody here published plugins of their own?** After you have connected again,
   private images of the earlier organization can no longer be pulled. So publish these
   plugins under the new organization then, or ask the people who run the registry now,
   before you disconnect. Public images work all the time.

2. [Take a backup and verify it](control-database-backup.md#take-a-backup-and-verify-it). It
   is the only place that still has the key of this connection afterwards.

3. Write down the name of the organization. The next command shows it too.

4. See that nobody is installing or upgrading a plugin, and that nobody begins.

5. An administrator disconnects. `identity` is the command from
   [Who does what](identity-migration.md#who-does-what). It says what is lost, and asks for
   the name of the organization:

   ```bash
   identity registry-disconnect
   ```

   Go on only when it answers `DISCONNECTED`. When it does not know, it says so: then enter
   it again. It answers `NOT_CONNECTED` when there is no connection any more.

   With `not_self_hosted` the connection comes from the configuration of control-api, and the
   command changes nothing. Whoever manages this configuration ends the connection there.

### Connect again

Only when the switch is made, an administrator has signed in, and the ways in are open:

1. Look which connection the key for the images belongs to. This prints no secret, and
   `<none>` is normal here:

   ```bash
   kubectl --context "${KCTX:?}" get secrets -A \
     --field-selector metadata.name=evenfire-registry-pull \
     -o custom-columns='NAMESPACE:.metadata.namespace,CONNECTION:.metadata.annotations.clerum\.io/pull-key-deployment-id'
   ```

2. An administrator [connects](../how-to/connect-to-registry.md) in Control UI, with
   **another name** for the organization.

3. control-api replaces the key by itself, within ten minutes. Run the command of step 1
   again until `CONNECTION` is a new value, the same in all three namespaces.

   Have you made one of these Secrets yourself? Then it is not replaced, and control-api
   makes no new key for the other namespaces either, so they keep the earlier one. Delete
   yours, and control-api makes all three. Or put a Secret of your own with the new key into
   each of the three namespaces.

4. **Only then** tell the people who run the registry the earlier name and the new one, and
   ask them to close the earlier connection. If it is closed before, plugins cannot pull
   their images any more.

**If you have disconnected and then do not switch,** connect again in the same way, also
with another name.

## Rehearse

The rehearsal stops nothing and switches nothing. It asks for the password of the
administrator, records the attestation, and says everything that would be against the
switch:

```bash
deploy/scripts/run-control-api-owner-command.sh --context "${KCTX:?}" --command activate \
  --login "${LOGIN:?}" --attestation "${ATTESTATION:?}" --approved-by "${APPROVED_BY:?}" \
  --handover "${HANDOVER:?}" --handover-reference "${HANDOVER_REFERENCE:?}" --dry-run
```

With a connection to a plugin registry it looks only at what can be seen without the
attestation, see [Before you disconnect](#before-you-disconnect).

**What a rehearsal does not try:** steps 5 to 10 of the script. It does not stop the
services, does not try the switch in the database, because that needs a database that
nobody uses, and does not start the services again.

On a minikube profile that builds its own images, add `--label-source docker`.

**If it says that somebody has to look at addresses,** it lists the ids of these members,
in a terminal only. With unified accounts, capitals and outer spaces in an address do not
matter any more. So look at each one: does it belong to this person, and to nobody else?
This shows the address of each id. With a database outside of the cluster, ask it with
your own tools:

```bash
kubectl --context "${KCTX:?}" -n control-plane exec -i deployment/control-postgres -- \
  sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "SELECT id, email, lifecycle_state FROM users ORDER BY id"' </dev/null
```

| Remark                     | Meaning                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `not_trimmed_lower_case`   | The address is stored with capitals or outer spaces. Members sign in with it as before                              |
| `letters_outside_ascii`    | It also has other letters than English ones. No sign-in finds this person until the address is stored in lower case |
| `key_depends_on_collation` | The database makes another address out of it. Correct the address                                                   |

Correct what is wrong, and rehearse again. When every address is right, give the command
the line with `--reviewed-addresses` that the rehearsal shows, also for the switch. It
counts for exactly these addresses.

Repeat the rehearsal until it says `Nothing is against the switch`.

## Switch

1. Tell people when it begins. Pause everything that changes the cluster by itself, as you
   found out in [Prepare](#prepare), and see that the daily backup does not run in this time.

2. Close every way in from outside: the Ingress or the tunnel of Control UI and Control
   API, and those of `profile-ui`, `external-rest-api`, `rpc-proxy` and `webhook-proxy`.

3. Run the same command without `--dry-run`, in a terminal that stays open:

   ```bash
   deploy/scripts/run-control-api-owner-command.sh --context "${KCTX:?}" --command activate \
     --login "${LOGIN:?}" --attestation "${ATTESTATION:?}" --approved-by "${APPROVED_BY:?}" \
     --handover "${HANDOVER:?}" --handover-reference "${HANDOVER_REFERENCE:?}"
   ```

4. It says what it does, and asks. It asks for a backup from after the closing, and shows
   the commands for it. It shows the new id of the installation, which stays for ever. You
   need not write it down.

   | Step of the script                               | If it stops after this step                          |
   | ------------------------------------------------ | ---------------------------------------------------- |
   | 1. Look at the installation                      | Nothing has changed                                  |
   | 2. Raise the release floor                       | An older release can no longer be deployed           |
   | 3. Every way in is closed, and there is a backup | As before. Open the ways in again                    |
   | 4. Collect the evidence, and check               | As before. The evidence is good for 15 minutes       |
   | 5. Stop the services                             | Nothing is switched, and services are stopped        |
   | 6. Try the switch, and take it back              | As after step 5                                      |
   | 7. **The switch**, after your last answer        | It is switched, and no administrator can sign in yet |
   | 8. Write it into the release floor               | It is switched, and services are stopped             |
   | 9. Start the services                            | It is switched, and everything runs                  |
   | 10. Compare the release floor with the database  | Done                                                 |

   Before step 7 you type the name of the context. Anything else starts the services again,
   and nothing is switched. During steps 7 and 8 Ctrl-C does nothing. Do not close the
   terminal.

   With a database outside of the cluster, this backup is yours to make, and yours to
   restore. Do not type `yes` before you are sure that it can be restored.

   Right before step 7 it looks once more whether a service or a pod has come back, and names
   it. Then something else has started it: pause that, and run the command again.

5. **Sign in before you open the ways in.** This opens a way to Control UI for this computer
   only. Leave it open in another terminal, where `KCTX` is set too:

   ```bash
   kubectl --context "${KCTX:?}" -n control-plane \
     port-forward --address 127.0.0.1 service/control-ui 13080:3000
   ```

   Go on only after it prints `Forwarding from 127.0.0.1:13080`: otherwise another program
   may have this port, and would get your password. Open that address in a browser on this
   computer, and sign in as an administrator, with the e-mail address of the member account
   and its password. An identity provider does not work there, only on the address that is
   configured for it.

   Control UI marks its session cookie as secure, and this address is plain http. Chromium
   keeps the cookie there. Other browsers were not tried. If the sign-in page comes back and
   names no error, take one that is based on Chromium.

6. Do what else the last lines of the script say: open the ways in, go on with what you have
   paused, and make a new backup. A backup from before the switch brings the old accounts
   back.

7. If you have disconnected from a plugin registry, [connect again](#connect-again).

8. With a database outside of the cluster, delete the Secret and your file with the login of
   its owner, when everything works:

   ```bash
   kubectl --context "${KCTX:?}" -n control-plane delete secret/control-api-postgres-owner
   ```

**Do not copy the output into a ticket or a log.** In a terminal it can have the ids of
accounts and a digest, and with the digest somebody could confirm an address that they
guess.

## If it stops

**Run the same command again, whatever happened.** It asks the database first, and goes on
from where the installation is. The last lines say what is true now. Start no service by
hand and do not change the release floor by hand.

**Is the file of the attestation gone?** After the switch the script does not need it any
more, so run the same command, with the same path. Before the switch it says that the file
is missing. If services are stopped, start them first, with the command below. Then build
the file again.

If something has set the release floor back after the switch, the command writes it again.
Pause what did it first.

To only look, which starts and stops nothing:

```bash
deploy/scripts/run-control-api-owner-command.sh --context "${KCTX:?}" --command status
```

It writes to the release floor in one case only: when the database says that it was
switched, and the release floor does not say it yet.

To give up a switch that is not made yet, and only start the services again:

```bash
deploy/scripts/run-control-api-owner-command.sh --context "${KCTX:?}" --command start
```

Once the switch is made, it refuses. Then run the command of the switch again.

If the services were stopped for more than 50 minutes, the script shows one more command
at its end. It deletes the `mcp-host` pods of recipes, which have lost their access and
still look healthy.

### What each reason means

When the switch is refused, nothing was switched. The script names the reasons:

| Reason                           | What to do                                                                                                                                                                                                                                                            |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registry_connected`             | The installation is connected to a plugin registry. Disconnect it before the switch, and connect it again afterwards: see [The plugin registry](#the-plugin-registry)                                                                                                 |
| `connections_open`               | Somebody is connected to the database, usually a backup that is running or somebody with `psql`. Wait until it has ended. A pooler, a monitor or an agent of the provider does not end by itself: find it by the role and the name that the script shows, and stop it |
| `busy`                           | Something held a table for too long. If nobody is connected, it was usually the autovacuum of PostgreSQL, otherwise a backup. Run the command again                                                                                                                   |
| `timed_out`                      | It took too long. Run the command again                                                                                                                                                                                                                               |
| `evidence_stale`                 | The evidence is older than 15 minutes. Run the command again, and answer sooner                                                                                                                                                                                       |
| `evidence_invalid`               | Look at `APPROVED_BY` and `HANDOVER_REFERENCE`: plain text, no address and no credential                                                                                                                                                                              |
| `manifest_not_ready`             | The administrators are not settled. See [What the manifest says](identity-migration.md#what-the-manifest-says)                                                                                                                                                        |
| `manifest_changed`               | An account of an administrator has changed since the attestation. Do [Write and send it](identity-migration.md#write-and-send-it) again, without sending it                                                                                                           |
| `approved_list_differs`          | The administrators are no longer the approved ones. As for `manifest_changed`                                                                                                                                                                                         |
| `addresses_not_reviewed`         | Somebody has to look at addresses, see [Rehearse](#rehearse)                                                                                                                                                                                                          |
| `CANONICAL_EMAIL_COLLISION`      | Two accounts have the same address, apart from capitals and outer spaces. Give one of them another address                                                                                                                                                            |
| `administrator_address_unusable` | An administrator could not sign in with their address. Correct it, and store it in lower case                                                                                                                                                                         |
| `password_work_abandoned`        | A check of a password has not ended. This is usual while people sign in: run the same command again after a minute. Only if it stays, see [Recover password verification ownership](../how-to/password-work-ownership-recovery.md)                                    |
| `schema_not_current`             | The migrations are not those of the release that is deployed. Finish the [upgrade](production.md#upgrades)                                                                                                                                                            |
| `floor_unreadable`               | The pod could not read the release floor. Look at the ConfigMap `control-api-release-floor`                                                                                                                                                                           |
| `floor_says_canonical`           | The release floor says that unified accounts administer, and the database does not. It is probably an older backup: see [After a restore](control-database-daily-backup.md#after-a-restore)                                                                           |
| `deployment_mismatch`            | **Stop: this is the database of another installation.** Find out which one                                                                                                                                                                                            |
| `record_missing`                 | The record of the accounts is gone. Restore a [backup](control-database-backup.md)                                                                                                                                                                                    |
| `unexpected_rules`               | The database already has rules of unified accounts, although old accounts administer. Restore a backup, or open an issue for Evenfire                                                                                                                                 |
| `designated_set_differs`         | At the last moment the administrators were not the approved ones. Run the command again. If it stays, open an issue for Evenfire                                                                                                                                      |
| `already_activated`              | It was switched before. Run the command again: it finishes what is left                                                                                                                                                                                               |
| `installed_unified`              | The installation began with unified accounts. There is nothing to switch                                                                                                                                                                                              |

## Go back

There is one way: [restore the backup](control-database-backup.md#restore-for-real) from
before the switch, on the release that is deployed. The release floor then still says that
unified accounts administer, and control-api would let no administrator in. The script puts
this back with `prepare-reactivation`, see
[After a restore](control-database-daily-backup.md#after-a-restore). Nobody changes the
release floor by hand.
