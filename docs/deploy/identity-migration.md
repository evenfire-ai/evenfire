# Identity migration: evidence and attestation

Administrators and members become one kind of account with the
[switch to unified accounts](unified-accounts.md). Before that, an
administrator attests that the installation is ready, and Control API says in a
**manifest** what is still missing. Nothing in this guide changes an account, a
sign-in or a permission.

Part of the attestation is what the Registry holds about each administrator: an
account, a role, tokens, keys. Control API cannot see this itself, so the operator
of the Registry reads it and sends it to you as evidence. Steps 1 to 3 describe
how you get it. Step 4 is the attestation.

The check applies to every deployment that is connected to a Registry: a
self-hosted one that was connected in Control UI, and a managed one that gets its
connection from the configuration. Control API decides whether it applies, and the
evidence cannot say that it does not.

**Disconnect before the switch to unified accounts, and connect again afterwards.** The
switch is not made while there is a connection, so for it you need no evidence: do
[The plugin registry](unified-accounts.md#the-plugin-registry). An installation without a
connection needs a statement instead: see
[What the result means](#what-the-result-means). Run the
blocks in [Who does what](#who-does-what), which define `identity` and the names that
the later commands use, and go on with [step 4](#4-attest).

**The evidence never closes the question of Registry access.** Whatever the
result is, this procedure ends no access to the Registry. In the terms of the
migration, containment stays **open**. See
[End the access of a person](#end-the-access-of-a-person).

## Rules

- **Change nothing in the Registry** to make the evidence look better.
- **Do not sign in to the Registry for this.** A sign-in changes what the evidence
  shows. Some pages of Control UI sign the administrator in as well: the API keys
  and the images in the Marketplace, and the form that creates a connector (MCP
  server). Leave them closed until the evidence is recorded.
- **Do not edit any file by hand.** If something is wrong, start again.
- **The evidence counts for 15 minutes**, from the time when the Registry operator
  took it. After that it no longer counts, even if it was accepted before, and you
  have to ask for it again.
- **The attestation counts for 15 minutes too**, from the moment it is recorded,
  with or without a connection to the Registry.
- **Never write a password, token or key into any of the files.**

## Who does what

| Step                       | Who                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1. Read the administrators | Somebody with `kubectl` access to the Evenfire cluster. Managed: also the staff of the managed service |
| 2. Ask for the evidence    | As step 1. The Registry operator takes it and sends it back                                            |
| 3. Confirm the deployment  | Managed: the staff of the managed service. Self-hosted: an administrator of Evenfire                   |
| 4. Attest                  | An administrator of Evenfire, with facts that somebody with `kubectl` access prepares                  |

**Work in this order,** and not in the order of the numbers. The evidence counts
for 15 minutes only:

1. Define the names in this section.
2. [Settle the administrators](#settle-the-administrators-first), and
   [prepare the facts](#prepare-the-facts). This can take days.
3. Agree on a time with everybody who has a part in the steps 1 to 4, also with the
   Registry operator.
4. At that time read the manifest, get the evidence with the steps 1 to 3, and
   attest, all within 15 minutes: [Write and send it](#write-and-send-it).

Only the operator of the Registry that your deployment uses can take the evidence.
For `registry.evenfire.ai` ask the support of Evenfire.

You need a checkout of the Evenfire release that runs in the cluster, and `jq`.
Run all commands in one shell, in the root of the checkout:

```bash
CONTEXT='<kube-context>'
NAMESPACE=control-plane
GFS_NAMESPACE=gfs
WORK=$(mktemp -d)
```

A managed tenant has namespaces of its own, `control-plane-<slug>` and
`gfs-<slug>`. The second one is for the Global File System. If you are not sure
about it, ask the installation:

```bash
kubectl --context "${CONTEXT:?}" -n "${NAMESPACE:?}" exec deployment/host-context-controller \
  -c host-context-controller -- printenv CONTEXT_MAPPER_GFS_NAMESPACE
```

If this prints nothing but `command terminated with exit code 1`, the setting is not
there, and the namespace is `gfs`.

An administrator of Evenfire uses the command line client. It needs only `curl`
and `jq`, and the file can be copied alone to another computer. It asks for the
password, signs in, sends one request, prints the answer as JSON and signs out.
Define a short name for it:

```bash
BASE_URL='https://<address of Control UI>/control-api'
LOGIN='<user name>'
identity() {
  deploy/scripts/identity-migration-client.sh --base-url "$BASE_URL" --login "$LOGIN" "$@"
}
```

`identity --help` shows the commands, the exit codes and the options.

The address has to be https, or http on the same computer, and it has to lead to
Control UI directly:

- **Control UI has a certificate of a private authority.** Name the file with the
  certificate of that authority:

  ```bash
  export CURL_CA_BUNDLE='<file>'
  ```

- **Control UI has only plain http, or another sign-in page stands in front of it.**
  Somebody with `kubectl` access opens a way past that on the computer where the
  client runs, in another terminal, and leaves it open for as long as it is used:

  ```bash
  kubectl --context "${CONTEXT:?}" -n "${NAMESPACE:?}" port-forward --address 127.0.0.1 \
    service/control-ui 13080:3000
  ```

  In that terminal `CONTEXT` and `NAMESPACE` have to be set as well. **Go on only
  after it prints `Forwarding from 127.0.0.1:13080`.** If it ends with an error
  instead, another program may have this port, and the client would send the password
  to that one. Then take another number for `13080`, there and here. The address for
  the client is:

  ```bash
  PORT=13080
  BASE_URL="http://127.0.0.1:$PORT/control-api"
  ```

  If the command in the other terminal ends, start it again before you use the client.

**Enter a command that asks for a password alone.** In this guide it is always the
only one in its block. Enter the password and wait for the answer before you paste
the next block. Some shells take a line that was pasted after the command as the
password. That is a failed sign-in, and five of them lock the account for 15
minutes.

### If the administrator works on another computer

This is usual when the administrator has no `kubectl` access. Copy
`deploy/scripts/identity-migration-client.sh` there. The administrator defines the
names in a shell on that computer, with the path of the copy:

```bash
WORK=$(mktemp -d)
BASE_URL='https://<address of Control UI>/control-api'
LOGIN='<user name>'
identity() {
  bash '<path of the copy>/identity-migration-client.sh' --base-url "$BASE_URL" --login "$LOGIN" "$@"
}
```

The administrator runs every `identity` command of this guide, and the staff with
`kubectl` access run all others. `$WORK` is another directory on each computer, so
these files have to be sent, and saved there under the same name:

| File                 | From              | To                | When                                                          |
| -------------------- | ----------------- | ----------------- | ------------------------------------------------------------- |
| `manifest.json`      | The administrator | The staff         | After reading the manifest, before the evidence is taken      |
| `corroboration.json` | The administrator | The staff         | Only for a self-hosted installation with a connection, step 3 |
| `attestation.json`   | The staff         | The administrator | When it is built. The administrator reads it before sending   |

From the time when the evidence is taken until the attestation is sent there are 15
minutes for all of this, also for telling the staff whether the administrator has
seen the entry in the access log. Without a connection to the Registry there is no
such limit, but nothing about an account or a plan may change in between. Send the
files in a way that only the two of you can read and change: they hold ids of
administrators.

## 1. Read the administrators

Say how to read the control database. If it runs in the cluster:

```bash
control_db() {
  kubectl --context "${CONTEXT:?}" -n "${NAMESPACE:?}" exec -i deployment/control-postgres -- \
    sh -c 'psql -XqAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
}
```

If it runs on an external server, use this instead, with an account that may read
the tables, and add the connection options that you normally use. With `-w`, `psql`
never asks for a password: put it into a
[password file](https://www.postgresql.org/docs/16/libpq-pgpass.html).

```bash
control_db() {
  psql -XqAt -v ON_ERROR_STOP=1 -w -h '<server>' -d '<database>' -U '<account>'
}
```

Then read the plans:

```bash
control_db >"$WORK/plan-revisions.json" <<'SQL'
SELECT coalesce(json_object_agg(legacy_admin_id, revision), '{}') FROM identity_migration_plans;
SQL
```

```bash
cat "$WORK/plan-revisions.json"
```

This prints the id of every administrator with the current revision of their
migration plan.

- **Only `{}`:** there are no plans yet.
  [Settle the administrators](#settle-the-administrators-first) first.
- **Nothing, or an error:** the command failed and nothing is known. Do not go on.
  Solve the error and run it again.

If only another computer reaches the database, `control_db` does not work here. Run
the `SELECT` above there with `psql -XqAt`. Save the line that it prints, unchanged, as
`plan-revisions.json` in the directory that `echo "$WORK"` prints here. A self-hosted
installation needs a second statement from there, the one between the quotes in the
next block.

Then set the id of the deployment in the Registry, and the id of the key that
Control API signs with. Key ids are not secret.

- **Self-hosted:** the control database has both.

  ```bash
  control_db <<<'SELECT deployment_id, key_id, status FROM registry_connection;'
  ```

  ```bash
  DEPLOYMENT_ID='<the first id that was printed>'
  KEY_ID='<the second id that was printed>'
  ```

  The status has to be `connected`. With `pending` or `approved`, finish
  [connecting](../how-to/connect-to-registry.md) first.

- **Managed:** the control database has no such row, and Control API knows only the
  id of the key:

  ```bash
  KEY_ID=$(kubectl --context "${CONTEXT:?}" -n "${NAMESPACE:?}" exec deployment/control-api -c control-api -- \
    printenv CONTROL_API_REGISTRY_VOUCHER_KID)
  echo "$KEY_ID"
  ```

  Send this id to the staff of the managed service and ask them for the id of the
  deployment:

  ```bash
  DEPLOYMENT_ID='<the id that they answer>'
  ```

## 2. Ask for the evidence

Send the Registry operator:

- The id of the deployment and the id of the key. This prints both:

  ```bash
  echo "deployment ${DEPLOYMENT_ID:?}, key ${KEY_ID:?}"
  ```

- The file `plan-revisions.json`, unchanged. It has the ids of all administrators
  that the evidence has to be about.
- The release of Evenfire that runs in the cluster. The evidence has to be made for
  this release.

They take the evidence and send you the file `transcript.json`. Save it unchanged,
under this name, in the directory that `echo "$WORK"` prints. Both files hold ids of
administrators, so send them in a way that only the two of you can read and change.

Check that the evidence is about the deployment of this Control API:

```bash
jq --arg keyId "$KEY_ID" '.signingKeyIds | any(. == $keyId)' "$WORK/transcript.json"
```

This has to print `true`. If it prints `false`, `DEPLOYMENT_ID` is the id of
another deployment, or the Registry no longer accepts the key of this one. Ask the
Registry operator, and do not go on before that is settled.

The evidence names the entry in the access log of the Registry that belongs to it:

```bash
jq .accessReference "$WORK/transcript.json"
```

Control API checks only how this is written, not whether it is true. So the
administrator who records the attestation has the Registry operator show them the
entry. **Without an entry the migration stays blocked:** ask for new evidence then.
The entry shows who had access. It does not prove what the evidence says.

## 3. Confirm the deployment

A second source, independent of the person who took the evidence, has to say the
same about the deployment. Do this after step 2, within the same 15 minutes.

It confirms the deployment only. What is said about the accounts rests on the
evidence of the Registry operator alone.

### Managed

The staff of the managed service look the deployment up themselves, and do **not**
copy from the evidence. Ask them for the file `corroboration.json`, and save it
unchanged, under this name, in the directory that `echo "$WORK"` prints.

### Self-hosted

Control API asks the Registry for the status of its own deployment and signs the
request with the key of the deployment. The key stays in Control API. The request
is not a sign-in and changes no account.

```bash
identity registry-status >"$WORK/corroboration.json"
```

```bash
cat "$WORK/corroboration.json"
```

If the file is empty, the reason is on the screen:

| Code                                    | What to do                                                                                                                                                                                                                                                                                                  |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not_self_hosted`                       | There is no connection, or the configuration holds the key. Follow [Managed](#managed), or go to step 4                                                                                                                                                                                                     |
| `registry_url_not_configured`           | Set `CLERUM_REGISTRY_URL` for Control API again                                                                                                                                                                                                                                                             |
| `registry_signing_material_unavailable` | Control API cannot read or use the key of the connection. After a change of its encryption key, set the earlier one again. Otherwise end the connection with **Start over** in Control UI under **Marketplace → Connect**, which deletes it for good, and [connect again](../how-to/connect-to-registry.md) |
| `registry_status_unavailable`           | The Registry gave no usable answer. Repeat it. If it stays, look for `identity_migration_registry_status_failed` in the log of Control API, which names the reason                                                                                                                                          |
| Every other code                        | See [Exit codes and refusals](#exit-codes-and-refusals)                                                                                                                                                                                                                                                     |

`designatedSub` is `null` here, because the status does not name the designated
administrator. For a self-hosted deployment it is taken from the evidence alone.

`transcript.json` and `corroboration.json` go into the attestation in step 4. When
the result is there, move `facts.json` out of the directory `$WORK` and delete the
directory. You need the facts [again](#4-attest) right before the switch, and
nothing else.

### How Control API recognizes its deployment

The evidence lists the ids of the keys that the Registry accepts from the deployment.

- **Self-hosted:** the id of the deployment and the id of the key both have to be
  those of the connection in the control database.
- **Managed:** Control API has no deployment id to compare with. It takes the one
  in the evidence, but only if the key id in its own configuration is in the list
  and the file of step 3 names the same deployment.

Without a key id on the side of Control API, or without a key in the list, the
evidence does not count.

## 4. Attest

The attestation is about the manifest as it is at that moment. If an account or a
plan changes afterwards, it no longer counts, and a new one is needed. Without any
change it counts for 15 minutes. So settle the administrators first, then look up
the facts, and get the evidence from the Registry (steps 1 to 3) last.

Keep the file with the facts, `facts.json`, outside of `$WORK`. The
[switch](unified-accounts.md) needs an attestation that is not older than 15 minutes, so
its script sends `attestation.json` again. Before you start it, check that the facts are
still true, and build the file again if an account or a plan has changed.

**A new shell does not know the names of this guide.** Run the blocks of
[Who does what](#who-does-what) again, and with a connection to the Registry also
all blocks of steps 1 to 3. Then copy `facts.json` into the new `$WORK`. Without the
context or a namespace the commands stop, because `kubectl` would otherwise ask the
cluster that is current on your computer, which may be another one.

### Settle the administrators first

**Set missing passwords first, and decide then.** A decision counts as long as the
member account stays as it was. A new password changes it, and so does ending all
sessions of the member ("sign out everywhere"): then you have to decide again. Do
neither for these members until the switch.

This looks at every administrator again and stores a plan for each. Run it again
after you have corrected an address, a link or a password:

```bash
identity classify
```

This prints the plans. They contain e-mail addresses:

```bash
identity plans
```

`fresh.blockers` says what is in the way, and `members` shows the member accounts
in question. Neither command changes anything about an account.

A decision says whether a member account belongs to the administrator. Write it
into the file `decision.json` in the directory that `echo "$WORK"` prints:

```json
{
  "legacyAdminId": "<id of the administrator>",
  "targetUserId": "<userId of the member>",
  "distinctUserIds": [],
  "observedDigest": "<fresh.digest of the plan>",
  "observedRevision": 1,
  "disposition": "same_person",
  "corroboration": {
    "identityRecord": "<where it is recorded who this person is>",
    "controlOfBothAccounts": "<how the person showed that both accounts are theirs>"
  },
  "reason": "<why you decide this>"
}
```

- `observedRevision` is the `revision` of the plan.
- `disposition` is `same_person`, or `distinct_person` if the member is somebody
  else. `distinctUserIds` names more members whose account the administrator does
  not take over.
- `targetUserId` is `null`, with `distinct_person`, for an account that was deleted
  or retired and that nobody takes over.

`matchedBy` in `members` says how a member was found:

- A member with `oidc_claim` and another address than the administrator's signs in
  through the OIDC provider with the administrator's address.
- A member with `operator_link` is or was linked to the administrator as a Desktop
  operator.

The decision has to name every member who signs in like that or whose link is
active: the right one in `targetUserId`, all others in `distinctUserIds`, also a
second account of the same person that is not kept.

Send it:

```bash
identity --payload "$WORK/decision.json" resolve
```

| Code when deciding       | What to do                                                                                                                                                  |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_resolution`     | The named field is missing or has another form. `targetUserId` can be `null` only with `distinct_person`, and `distinctUserIds` cannot name the same member |
| `plan_not_found`         | There is no plan for this administrator. Check the id, or run `identity classify`                                                                           |
| `plan_revision_conflict` | The plan is newer than the one that you read. Read the plans again and check whether the decision is still right                                            |
| `observation_stale`      | An account has changed since the plan was made. Run `identity classify`, read the plans again and check whether the decision is still right                 |
| `target_not_a_match`     | `same_person` is possible only for a member with a value in `matchedBy`. Correct the address first, and run `identity classify`                             |
| `member_not_shown`       | The plan does not show one of these members. Take the ids from `members`                                                                                    |
| `member_still_active`    | `targetUserId` is `null`, but the member account is active. Name the member                                                                                 |
| `nothing_to_decide`      | There is no member account in question, so no decision is needed                                                                                            |
| `reserved_user_id`       | This id is reserved for a new account of the administrator. Take the ids from `members`                                                                     |

| Blocker                                                                                             | Cause                                                                                                                                                       | What settles it                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EMAIL_MISSING`                                                                                     | The administrator has no e-mail address                                                                                                                     | Enter one                                                                                                                                                                                                                                                                                  |
| `ADDRESS_BINDING_CONFLICT`                                                                          | Another administrator, also a disabled one, or more than one member has this address. Or a decision says that the member with this address is somebody else | Correct an address                                                                                                                                                                                                                                                                         |
| `SAME_PERSON_UNVERIFIED`                                                                            | There is a member account in question, and no decision                                                                                                      | Decide                                                                                                                                                                                                                                                                                     |
| `RETIRED_TARGET`                                                                                    | The member account is retired                                                                                                                               | If only a link names it and it is somebody else's, decide that. If they have the same address, give the administrator another one, classify, and decide with `targetUserId` `null`. If a link names it and it was the administrator's own, there is no way yet: open an issue for Evenfire |
| `TARGET_USER_REMOVED`                                                                               | The member account was deleted                                                                                                                              | Decide for another member, or with `targetUserId` `null`                                                                                                                                                                                                                                   |
| `TARGET_CHANGED`                                                                                    | Since the decision the member account got another address or a new password, or all its sessions were ended                                                 | If it is the administrator's, make the addresses equal and decide again. If not, decide that it is somebody else's                                                                                                                                                                         |
| `LINKED_EMAIL_DIVERGENCE`                                                                           | The linked member, or one who signs in through the OIDC provider with the administrator's address, has another address                                      | If it is the administrator's, make the addresses equal and decide. If not, name them in `distinctUserIds` of the decision for the right member, or decide `distinct_person` if there is none                                                                                               |
| `RELATIONSHIP_EMAIL_CONFLICT`                                                                       | A link names one member, and another one has the address                                                                                                    | If the one with the address is right, decide `same_person` for them and name the linked one in `distinctUserIds`. If the linked one is right, correct the addresses first                                                                                                                  |
| `HISTORICAL_LINK_AMBIGUITY`                                                                         | Links or the OIDC provider name more than one member                                                                                                        | Decide `same_person` for the right one and name the others in `distinctUserIds`. The same decision without them changes nothing                                                                                                                                                            |
| `RELATIONSHIP_CONFLICT`                                                                             | Another administrator is or was linked to this member                                                                                                       | Decide for the other administrator that the member is somebody else. Revoking the link alone does not settle it. If the member is theirs, correct the address of this one                                                                                                                  |
| `CREDENTIAL_CONFLICT`                                                                               | Both accounts have a password, and nobody has decided that they belong together                                                                             | Decide                                                                                                                                                                                                                                                                                     |
| `CREDENTIAL_FORMAT_UNSUPPORTED`, `CREDENTIAL_COMPATIBILITY_UNVERIFIED`, `TARGET_CREDENTIAL_MISSING` | The password that stays is missing, or members cannot sign in with its format. It is the member's, or the administrator's if there is no member account     | Set a new password for that account                                                                                                                                                                                                                                                        |

### Prepare the facts

Every field is required. Where the table allows it, a field can be
`{"notApplicable": "<reason>"}`. The manifest shows the reason to every
administrator, so write no credential into it.

| Field                       | What to enter                                                                                                                                                                                                                                                                                                                          |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `observedDigest`            | `digest` of the manifest that the administrator has read                                                                                                                                                                                                                                                                               |
| `censusVersion`             | The release of Evenfire that the images come from, for example `1.2.3`. Its checkout has the [list of code that reads or writes the accounts of administrators](../architecture/identity-authority-census.json). Compare with it what else uses these accounts here, such as your own scripts and reports: the list does not know them |
| `releasePins`               | The images that run: `controlApi`, `gfsController` and `workflowRecipes`, each with a version or a digest. An image without one, or with `latest`, keeps the manifest blocked. Control API notices no other tag that moves: for one such as `main`, enter the digest of the image that runs. No Global File System: see below          |
| `floorState`                | `{"requiredCapabilities": "<value>"}` with the value of the [release floor](production.md#install-order), or `""` if there is none. It has to name `control-api:identity-foundation`. With an external database, [record it first](#record-the-release-floor-for-an-external-database)                                                 |
| `gfsIdentitySchema`         | For `writer` and `reader`: `podCount`, and in `pods` every pod with its `name` and in `prepared` the number that it exports as `gfs_identity_schema_prepared`. All of them have to be `1`. No Global File System: see below                                                                                                            |
| `oldReaderSmoke`            | Only what you have checked yourself: an earlier release that still ran after the migration read its data and signed people in: `{"result": "passed", "release": "<version>", "reference": "<where it is recorded>"}`. Otherwise not applicable, see below                                                                              |
| `watchAndFeed`              | After the migration, Global File System in Control UI shows a change made elsewhere without a reload, in an open file and in an open list: `{"result": "passed", "reference": "<where it is recorded>"}`. No Global File System: see below                                                                                             |
| `backupReference`           | The [backup](control-database-backup.md) taken after the migration                                                                                                                                                                                                                                                                     |
| `restoreCheck`              | That this backup [restores](control-database-backup.md), like `watchAndFeed`                                                                                                                                                                                                                                                           |
| `recoveryOwner`             | Who repairs the installation if a later step fails                                                                                                                                                                                                                                                                                     |
| `oidcCallback`              | A member signed in through the OIDC provider, like `watchAndFeed`. Not applicable only if members cannot sign in through one: with `CONTROL_API_OIDC_MEMBER_SIGN_IN` set, a reason keeps the manifest blocked. If nobody can sign in through it, repair its settings, or unset that switch if members no longer use it                 |
| `managedServiceVersion`     | `{"version": "<version>"}` of the managed service. Not applicable for a self-hosted installation                                                                                                                                                                                                                                       |
| `memberRegistrationVersion` | `{"version": "<version>"}` of the service that registers members. Not applicable if none is used                                                                                                                                                                                                                                       |
| `registry`                  | The evidence of steps 1 to 3, or `{"neverConnected": "<reason>"}`, or `{"disconnected": "<reason>"}`                                                                                                                                                                                                                                   |

These commands show the images and the release floor:

```bash
kubectl --context "${CONTEXT:?}" -n "${NAMESPACE:?}" get deployment control-api workflow-recipes \
  -o custom-columns='NAME:.metadata.name,IMAGE:.spec.template.spec.containers[*].image'
kubectl --context "${CONTEXT:?}" -n "${GFS_NAMESPACE:?}" get deployment gfsc-writer gfsc-reader \
  -o custom-columns='NAME:.metadata.name,IMAGE:.spec.template.spec.containers[*].image'
kubectl --context "${CONTEXT:?}" -n "${NAMESPACE:?}" get configmap control-api-release-floor \
  --ignore-not-found -o jsonpath='{.data.requiredCapabilities}'
```

This shows the pods of the Global File System and the role of each, and then asks
every one of them, because the address of the service answers with one pod only:

```bash
kubectl --context "${CONTEXT:?}" -n "${GFS_NAMESPACE:?}" get pods -l app=gfs-controller -L clerum.io/gfsc-role
for POD in $(kubectl --context "${CONTEXT:?}" -n "${GFS_NAMESPACE:?}" get pods -l app=gfs-controller -o name); do
  echo "$POD"
  kubectl --context "${CONTEXT:?}" -n "${GFS_NAMESPACE:?}" exec "$POD" -- node -e '
    fetch("http://localhost:" + process.env.GFS_PORT + "/metrics")
      .then(answer => answer.text())
      .then(text => console.log(
        /^gfs_identity_schema_prepared .*$/m.exec(text)?.[0] ?? "no such series"))'
done
```

Enter every pod with its number, and in `podCount` the number of pods with that
role. `no such series` means that the pod runs an older image. That is `null` and
not `0`: update the image and ask again.

#### Without the Global File System

This shows whether the installation uses it. Another installation in the same
cluster can have one of its own, so first make sure that `GFS_NAMESPACE` is
[right](#who-does-what):

```bash
kubectl --context "${CONTEXT:?}" -n "${GFS_NAMESPACE:?}" get globalfilesystems
kubectl --context "${CONTEXT:?}" -n "${GFS_NAMESPACE:?}" get pods -l app=gfs-controller
```

If both answer that they found no resources, or the first one says that there is no such
resource type, there is no image, no pod and nothing to watch. State a reason for
all three together, and never a number of pods:

```json
{
  "releasePins": {
    "controlApi": "<image>",
    "gfsController": { "notApplicable": "<reason>" },
    "workflowRecipes": "<image>"
  },
  "gfsIdentitySchema": { "notApplicable": "<reason>" },
  "watchAndFeed": { "notApplicable": "<reason>" }
}
```

If only some of them have a reason, the attestation is refused. If a command shows
something, or fails in another way, the reason would not be true.

You can leave the three out only if the file system never held a file. As long as the
control database has a record of one, also of a deleted one, the three fields stay
open and the manifest stays blocked. If you had a Global File System and removed it, open an issue for Evenfire.

#### If nobody checked an earlier release here

Whether an earlier release still works with the new schema depends on the two
releases, not on your installation. It can be checked only during the upgrade: see
[Identity migration schema](releases-and-upgrades.md#identity-migration-schema).
Never enter `passed` for something that nobody checked here. State the reason:

- No earlier release ever ran in this installation:
  `{"notApplicable": "New installation, no earlier release ran here"}`.
- Nobody checked it during the upgrade. Look in the
  [notes of the release](https://github.com/evenfire-ai/evenfire/releases) for the
  earlier release that was tested with this schema, if there was such a test, and
  name it:
  `{"notApplicable": "Not checked here. The notes of <release> name <earlier release> as tested"}`.
  If the notes name none, say that in the reason instead.

#### Record the release floor for an external database

With an external control database no script records the floor. Do it by hand after
[the migration](production.md#migrate-an-external-database) has run:

```bash
kubectl --context "${CONTEXT:?}" -n "${NAMESPACE:?}" create configmap control-api-release-floor \
  --from-literal=requiredCapabilities=control-api:identity-foundation
```

From then on the [release floor check](production.md#install-order) refuses older
releases there too, if you run it from a checkout of this release or a later one.
The scripts up to v0.14.0 do not check, and nothing refuses a `kubectl apply -k`.
Going back to an older release is not supported.

If the error says `already exists`, nothing was changed. Look at the value with the
command [above](#prepare-the-facts). If it names `control-api:identity-foundation`,
you are done. Otherwise this keeps what is there and adds the entry:

```bash
FLOOR=$(kubectl --context "${CONTEXT:?}" -n "${NAMESPACE:?}" get configmap control-api-release-floor \
  -o jsonpath='{.data.requiredCapabilities}') &&
  kubectl --context "${CONTEXT:?}" -n "${NAMESPACE:?}" patch configmap control-api-release-floor \
    --type merge \
    -p "{\"data\":{\"requiredCapabilities\":\"${FLOOR:+$FLOOR,}control-api:identity-foundation\"}}"
```

#### Results

**Enter what you found, also if it is bad.** A check that failed is recorded, and
the manifest stays blocked until a later attestation says that it passed.

Write no command line, no connection string and no credential into a reference. It
has at most 500 characters: letters, digits, spaces and `. , : ; / # _ - ( ) +`. Every
other character is refused, and so are the words `password`, `passphrase`, `passwd`,
`pwd`, `secret`, `bearer`, `basic` and `authorization`, also as part of another
word. Write names without an apostrophe: `OBrien`. Control API cannot tell a token
from an id, so read what you wrote once more. A reference needs a letter or a digit.
A text that is still `<...>` as in this guide is refused.

### Write and send it

Read the manifest:

```bash
identity manifest >"$WORK/manifest.json"
```

```bash
jq '{digest, blockers}' "$WORK/manifest.json"
```

The client says that the installation is not ready. That is expected here. Settle
every blocker except `NO_CURRENT_ATTESTATION`, `ATTESTATION_INCOMPLETE` and
`REGISTRY_EVIDENCE_UNVERIFIED` first. **Run both blocks again after the last one:**
settling a blocker changes the digest, and the attestation is refused with the old
one.

Then write the facts into the file `facts.json` in the same directory:

```json
{
  "censusVersion": "<release>",
  "releasePins": {
    "controlApi": "<image>",
    "gfsController": "<image>",
    "workflowRecipes": "<image>"
  },
  "floorState": { "requiredCapabilities": "<value>" },
  "gfsIdentitySchema": {
    "writer": { "podCount": 1, "pods": [{ "name": "<pod>", "prepared": 1 }] },
    "reader": { "podCount": 1, "pods": [{ "name": "<pod>", "prepared": 1 }] }
  },
  "oldReaderSmoke": { "notApplicable": "<reason>" },
  "watchAndFeed": { "result": "passed", "reference": "<ticket>" },
  "backupReference": "<name of the backup>",
  "restoreCheck": { "result": "passed", "reference": "<ticket>" },
  "recoveryOwner": "<person>",
  "oidcCallback": { "notApplicable": "<reason>" },
  "managedServiceVersion": { "notApplicable": "<reason>" },
  "memberRegistrationVersion": { "version": "<version>" }
}
```

**With a connection to the Registry,** and not for the switch, which needs an installation
that is [disconnected](unified-accounts.md#the-plugin-registry): get the evidence now
(steps 1 to 3) and add it. The administrator who attests has the Registry operator show
them the entry in the access log:

```bash
jq -c .accessReference "$WORK/transcript.json"
SEEN=false
```

Only when they have seen it:

```bash
SEEN=true
```

```bash
jq --slurpfile manifest "$WORK/manifest.json" --slurpfile transcript "$WORK/transcript.json" \
  --slurpfile corroboration "$WORK/corroboration.json" --argjson seen "$SEEN" '. + {
    observedDigest: $manifest[0].digest,
    registry: {
      transcript: $transcript[0],
      corroboration: $corroboration[0],
      accessLogEntrySeen: $seen
    }
  }' "$WORK/facts.json" >"$WORK/attestation.json"
```

**Without a connection now,** say which of the two is true. It was
never connected to a Registry:

```bash
STATEMENT=neverConnected
```

Or it was connected once, and is not any more:

```bash
STATEMENT=disconnected
```

Write the reason into a file, and for `disconnected` also since when. Every character may
be in it, also an apostrophe:

```bash
cat >"$WORK/reason.txt" <<'TEXT'
<why it was never connected, or why and when it was disconnected>
TEXT
```

```bash
jq --slurpfile manifest "$WORK/manifest.json" --rawfile reason "$WORK/reason.txt" \
  --arg statement "${STATEMENT:?}" '. + {
    observedDigest: $manifest[0].digest,
    registry: { ($statement): $reason }
  }' "$WORK/facts.json" >"$WORK/attestation.json"
```

Then an administrator of Evenfire sends it:

```bash
identity --payload "$WORK/attestation.json" attest
```

```bash
identity manifest
```

The answer to the first command says `RECORDED`. That is not the same as ready:
only the manifest says whether the installation is. Nobody can change or delete an
attestation. The newest one counts, and a newer one replaces it.

**After `observation_stale`,** or if you change anything about an account or a plan,
start this section again: read the manifest, settle what is new, and build
`attestation.json` again with the same `facts.json`. If a plan has changed, ask for
the evidence from the Registry again first (steps 1 to 3).

### Exit codes and refusals

| Exit code     | Meaning                                                                                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0             | Done. For `manifest`: ready                                                                                                                                                                                                                         |
| 1             | Refused or without an answer, and this call recorded nothing. The code and the field are on the screen. With `--idempotency-key` the earlier call can have been recorded all the same: solve what is in the way, and run it again with the same key |
| 2             | Wrong usage. Nothing was sent                                                                                                                                                                                                                       |
| 3             | Only for `manifest`: not ready                                                                                                                                                                                                                      |
| 4             | Nobody knows whether it was recorded, or it was recorded and the answer could not be printed. Run the same command with the same file and with the key that the client shows. It is recorded once only                                              |
| 129, 130, 143 | You stopped it. If the client shows a key, the same applies as for 4                                                                                                                                                                                |

| Code when attesting                                                       | What to do                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_attestation`                                                     | The named field is missing, has another form, or has a character or a word that is not allowed. Correct it in `facts.json`, and build `attestation.json` again                                                                                                                                                                                                                           |
| `invalid_attestation` with a field that begins with `registry.transcript` | The evidence has a form that Control API does not take. Do not edit it. `signingKeyIds` or `subjects`: there may be too many, see [When repeating does not help](#when-repeating-does-not-help). Every other field: tell the Registry operator which one it is, and ask for new evidence as in [step 2](#2-ask-for-the-evidence). With `registry.corroboration` repeat step 3 |
| `observation_stale`                                                       | An account or a plan has changed since you read the manifest. Start [Write and send it](#write-and-send-it) again                                                                                                                                                                                                                                                                        |
| `registry_evidence_unverified`                                            | The evidence does not count. See the cause in [What the result means](#what-the-result-means)                                                                                                                                                                                                                                                                                            |
| `registry_connected`                                                      | It says `neverConnected` or `disconnected`, but there is a connection. [Disconnect](unified-accounts.md#disconnect) before the switch, and [connect again](unified-accounts.md#connect-again) afterwards                                                                                                                                                                                 |
| `registry_not_connected`                                                  | It has evidence, but there is no connection now. State `disconnected` if there was one before, otherwise `neverConnected`                                                                                                                                                                                                                                                                |

| Code of every command             | What to do                                                                                                                                                                                                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `no_connection`, `no_answer`      | Control UI does not answer. Check `BASE_URL`, the network, and the certificate: see [Who does what](#who-does-what)                                                                                                                  |
| `sign_in_refused`                 | The user name or the password is wrong, or the session has ended. Do not guess: five wrong passwords lock the account                                                                                                                |
| `account_locked`                  | Too many wrong passwords. Wait 15 minutes                                                                                                                                                                                            |
| `too_many_requests`               | Wait for as long as the client says, or a few minutes if it says nothing. `plans` and `manifest` work together 30 times a minute for one administrator                                                                               |
| `sign_in_failed`                  | Control API cannot sign anybody in at the moment. Look at its log                                                                                                                                                                    |
| `no_session`, `unexpected_answer` | With HTTP 500 or higher, look at the log of Control API. Otherwise the answer does not come from it: `BASE_URL` has to end with `/control-api`, and no other sign-in page may be in front of it: see [Who does what](#who-does-what) |
| `migration_closed`                | Member accounts administer this installation already. There is nothing left to prepare                                                                                                                                               |
| `actor_not_current`               | The administrator was disabled, or the session has ended. Run it again as an active administrator                                                                                                                                    |
| `schema_not_complete`             | See `SCHEMA_NOT_COMPLETE` below                                                                                                                                                                                                      |
| `stored_plan_unreadable`          | A stored plan is damaged. Stop, and open an issue for Evenfire, with the code and without the contents of the row                                                                                                                    |
| `idempotency_key_reused`          | The key belongs to another request. Leave `--idempotency-key` out                                                                                                                                                                    |
| `identity_migration_busy`         | Control API could not finish in time, or the connection to the Registry was just replaced. If the client shows a key, run it again with that key. Otherwise run it again                                                             |

### What the manifest says

`status` is `READY_FOR_REVALIDATION` or `BLOCKED`. It is worked out at every
read and stored nowhere, so read it again right before you rely on it. It is
`BLOCKED` again 15 minutes after the attestation, and with a connection to the
Registry 15 minutes after the evidence was taken, if that is earlier.

`attestation.notApplicable` shows every field that has a reason in place of a fact,
with the reason. `registry` is there too when the attestation says that the
installation was never connected, and `registry.disconnected` when it says that it was
disconnected. Control API cannot check a reason, so the reasons
are looked at again before the switch.

`registryContainment` is always `OPEN`: see
[End the access of a person](#end-the-access-of-a-person). `registry.facts` shows
the evidence: see [What the evidence contains](#what-the-evidence-contains).

`pending` counts the open invitations and
resets of administrators and members, changes of e-mail addresses and links of
Desktop operators that the later switch will revoke. They block nothing.

| Blocker                        | Cause                                                                                                                                                                       | What to do                                                                                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SCHEMA_NOT_COMPLETE`          | `schemaShape` is `ABSENT` or `PARTIAL`: the [migration](releases-and-upgrades.md#identity-migration-schema) has not run. `RECORD_DRIFT`: its record and the tables disagree | Run the migration of this release. With `RECORD_DRIFT` do not repair tables by hand: restore a backup, or open an issue for Evenfire                 |
| `NO_ADMINISTRATOR`             | No administrator is active                                                                                                                                                  | Activate one                                                                                                                                         |
| `NO_CURRENT_PLAN`              | There is no plan for this administrator, it is out of date, or it cannot be read                                                                                            | `identity classify`. If that answers `stored_plan_unreadable`, see [above](#exit-codes-and-refusals)                                                 |
| `NO_CURRENT_ATTESTATION`       | Nobody has attested, the attestation is older than 15 minutes, or something has changed since                                                                               | Attest again, without `--idempotency-key`: a repeated key shows the earlier receipt and makes nothing newer                                          |
| `ATTESTATION_INCOMPLETE`       | `attestation.openFields` names what is missing, failed, or not as the table above asks for                                                                                  | Settle it, and attest again. `registry`, although you stated `neverConnected` or `disconnected`: see [What the result means](#what-the-result-means) |
| `REGISTRY_EVIDENCE_UNVERIFIED` | `registry.cause` says why, often `stale`                                                                                                                                    | See [What the result means](#what-the-result-means), and attest again with new evidence                                                              |
| Every other code               | It is about the member account of one administrator                                                                                                                         | See [Settle the administrators first](#settle-the-administrators-first)                                                                              |

## What the evidence contains

The manifest shows it in `registry.facts`:

| Field                        | What it says                                                                                                         | What you do                                                                                 |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `deploymentId`, `orgId`      | The deployment and its organization in the Registry                                                                  | Compare the first one with `DEPLOYMENT_ID`                                                  |
| `status`                     | The status of the deployment. Only `approved` counts                                                                 | Any other status: see [When repeating does not help](#when-repeating-does-not-help)         |
| `designatedSub`              | The id of the designated administrator, or `null`                                                                    | If this is not the right person, ask the Registry operator                                  |
| `signingKeyIds`              | The ids of the keys that the Registry accepts from the deployment                                                    | The key of this Control API has to be there: see [step 2](#2-ask-for-the-evidence)          |
| `capturedAt`                 | When the evidence was taken                                                                                          | After 15 minutes ask for new evidence                                                       |
| `subjects`                   | One entry for each administrator, with the id in `sub`                                                               | Look for people who should no longer have access, and [end it](#end-the-access-of-a-person) |
| `accounts` in an entry       | The accounts of the administrator in the Registry, each with its `role`, and `tokens`, `keys` and `grants` as counts | As for `subjects`. What the other words in it say, the Registry operator can tell you       |
| `accountsInOtherDeployments` | How many accounts with the id of the administrator belong to another deployment                                      | Above zero: see below                                                                       |

An administrator without an account is listed too, with an empty list of accounts.
That is the difference between "looked and found nothing" and "not looked".

There are two usual reasons for a number above zero in `accountsInOtherDeployments`:
this installation was connected before, and connecting again made a new deployment, or
another installation has the same ids, for example after a copy of the database. **The
list of accounts is not everything then.** First confirm with the Registry operator
that they are accounts of this person. If they are, containment has to cover them too.

The files hold no credential, but they do hold ids of administrators. Treat them
as confidential.

There are upper limits, and evidence above them is refused: 1000 administrators and
100 signing keys. See [When repeating does not help](#when-repeating-does-not-help).

## What the result means

The manifest has the result in the field `registry.trust`, and the cause in
`registry.cause`:

| Result                         | Meaning                                                                                                                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NOT_APPLICABLE`               | The deployment has no Registry connection: none in the control database, and neither a voucher key nor a key id in the configuration. Only Control API can say this. The attestation also needs the statement below. |
| `CORROBORATED`                 | The evidence is complete, recent and about this deployment, and the second source agrees.                                                                                                                            |
| `REGISTRY_EVIDENCE_UNVERIFIED` | The evidence does not count. The cause says why, and the migration stays blocked until there is evidence that does.                                                                                                  |

**`NOT_APPLICABLE` means that there is no connection now.** It does not say whether
there was one before. The administrator who records the attestation therefore has
to state in it which one is true, with a reason: this installation was **never
connected**, or it was **disconnected**. Without the statement the migration stays
blocked.

If a connection was removed, "never connected" would be wrong. Control API notices this if
evidence was ever attested here: `registry` then stays in `attestation.openFields` until
the attestation says `disconnected`. That counts only while there is no connection. If
somebody connects again after the attestation, the migration is blocked again, and the
switch is refused.

"Disconnected" ends no access in the Registry either. The earlier organization still
exists there, with its keys and tokens. Tell the people who run the Registry, as
[Connect again](unified-accounts.md#connect-again) says.

If the Registry is gone, or refuses this deployment,
[disconnect](unified-accounts.md#disconnect) and state that.

**`CORROBORATED` does not mean that access is under control.** It means that the
evidence covers every administrator, is recent and is about this deployment. That
the accounts are listed correctly rests on the Registry operator alone. Accounts in
other deployments are only counted. Containment stays **open**: no token, key or role
ends through this procedure, and it is settled in a later step of the migration.

Control API checks in the order of this table and names the first cause that it
finds. A single field that is missing or cannot be read is named first of all,
with the cause that belongs to that field. The age of the second source is checked
last.

| Cause                      | What is wrong                                                                                                                                                                                                                 | What to do                                                                                                                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `template_mismatch`        | There is no transcript, it has unknown fields, or it was made for another release of Evenfire                                                                                                                                 | Tell the Registry operator which release runs in the cluster, and start at step 2                                                                                                                                                                     |
| `digest_mismatch`          | The content is not the content that the digest was made of                                                                                                                                                                    | Start again at step 2, and edit nothing                                                                                                                                                                                                               |
| `binding_mismatch`         | It is about another deployment, the key of this Control API is not among the listed keys, the deployment is not `approved` in the Registry, a self-hosted connection is not `connected` here, or there are more than 100 keys | Check `DEPLOYMENT_ID` and `KEY_ID` as in steps 1 and 2. Finish or repair the connection. Not `approved`, or more than 100 keys: see below                                                                                                             |
| `stale`                    | The evidence or the second source is older than 15 minutes, lies in the future, or has a date that cannot be read                                                                                                             | Repeat steps 1 to 3. If it is stale right after it was taken, or a time lies in the future, check the clock of the control database, and ask the Registry operator to check theirs. For a managed deployment ask the staff of the managed service too |
| `plan_revision_mismatch`   | A migration plan changed, was added or is missing since step 1                                                                                                                                                                | Repeat steps 1 to 3                                                                                                                                                                                                                                   |
| `incomplete_subjects`      | An administrator is missing, listed twice or not expected, their entry cannot be read, or there are more than 1000                                                                                                            | Repeat steps 1 to 3, and send the file with all ids. More than 1000: see below                                                                                                                                                                        |
| `missing_access_reference` | A part of the access reference is missing, empty, longer than 500 characters, or has a character or a word that is not allowed                                                                                                | Tell the Registry operator, and ask for new evidence with an access reference. If a real credential was in it, they have to revoke that credential                                                                                                    |
| `uncorroborated_binding`   | There is no second source, it is the one for the other kind of deployment, or it names another deployment, organization, status or designated administrator than the evidence                                                 | Repeat step 3. If the two still differ, stop and ask the Registry operator                                                                                                                                                                            |

### When repeating does not help

- **The deployment is not `approved`.** This command shows its status:

  ```bash
  jq -r .status "$WORK/transcript.json"
  ```

  - `pending`: ask the Registry operator to decide on the request to connect.
  - `rejected`: ask the Registry operator for the reason, and
    [connect again](../how-to/connect-to-registry.md).
  - `suspended`: ask the Registry operator whether the suspension can end. The migration
    stays blocked as long as the deployment is suspended and connected.

  When the deployment is `approved`, start at step 1.

- **More than 100 signing keys.** `jq '.signingKeyIds | length'` with the same file
  shows the number. Ask the Registry operator to retire the keys that Control API
  no longer uses. Then start at step 2.
- **More than 1000 administrators.** This release of Evenfire cannot take the
  evidence. Stop, and open an issue for Evenfire. Do not attach the files.

## End the access of a person

Somebody who no longer administers Evenfire can still have access to the Registry.
Disabling the administrator in Evenfire does not end it, and neither does this
procedure. So do this:

1. Disable the administrator in Evenfire.
2. Ask the Registry operator to end the access of this person. Send them the id of
   the administrator, and the id of the deployment as in
   [step 1](#1-read-the-administrators). The evidence does not list everything that
   a person can use, so ask them to look for the rest as well.
3. Have them confirm that it is done.

This is not part of taking the evidence. If the access of somebody was ended, ask
for new evidence afterwards.
