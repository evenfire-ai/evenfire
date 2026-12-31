# Running evenfire on your own cluster

This page is for operators who want to run evenfire on a real Kubernetes
cluster, not on minikube. It lists what the cluster needs, what you must write
yourself, the install order, and what this repository does not provide.

This repository ships Kubernetes manifests ([`deploy/base`](../../deploy/base)),
a CRD Helm chart ([`charts/clerum-crds`](../../charts/clerum-crds/README.md)),
release images on `ghcr.io/evenfire-ai`, and bootstrap scripts. The only
overlays in the repository are the minikube ones. **There is no production
overlay.** You write your own overlay on top of `deploy/base`, and
[`deploy/overlays/minikube`](../../deploy/overlays/minikube) is the worked
example to copy from.

> Code and API group still use the historical name **clerum** (`clerum.io`,
> `CLERUM_*`). Same project.

## What "production" means here

- All platform services run on a real cluster (not a single dev-mode `mcp-host`).
- The JWT auth chain is on the external edges (desktop → rpc-proxy,
  service → control-api). `mcp-host` runtime routes still use edge trust
  headers, restricted by NetworkPolicy.
- Default-deny NetworkPolicies are enforced by the CNI.
- Secrets and LLM keys live in cluster Secrets.
- Workloads run non-root with capabilities dropped. The connector-image
  allowlist is switched from audit to enforce.

## What your cluster needs

| Requirement                              | Why                                                                                                                                                                                                                                                                   |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Kubernetes 1.30 or newer**             | [`deploy/base/cluster-wide/workflowrecipe-admission.yaml`](../../deploy/base/cluster-wide/workflowrecipe-admission.yaml) uses `ValidatingAdmissionPolicy` at `admissionregistration.k8s.io/v1`, which is GA from 1.30. Older API servers reject the apply.            |
| **A CNI that enforces NetworkPolicy**    | Every namespace starts from deny-all. The isolation model depends on the CNI enforcing it, including `ipBlock` egress rules to the API server endpoint. The minikube setup uses Calico. A CNI that ignores NetworkPolicy runs the platform with no network isolation. |
| **Cluster-scoped install rights**        | You install CRDs, ClusterRoles, ClusterRoleBindings, PriorityClasses (`clerum-batch`, `clerum-service`, `clerum-interactive-host`) and ValidatingAdmissionPolicies. See [`deploy/base/cluster-wide`](../../deploy/base/cluster-wide).                                 |
| **CoreDNS labeled `k8s-app: kube-dns`**  | Base DNS egress rules select pods in `kube-system` with that label. If your cluster DNS uses another label, patch those rules.                                                                                                                                        |
| **Block storage (RWO)**                  | Postgres (`control-postgres-data`, 5Gi), one workspace PVC per agent (10Gi default), SharedFileSystem PVCs (RWO by default), per-recipe workflow output PVCs.                                                                                                         |
| **RWX storage (only for legacy output)** | Base still creates the legacy shared `clerum-workflow-output` PVC (RWX, 1Gi). New WorkflowRecipes do not mount it. See [workflow output PVC upgrade](workflow-output-pvc-upgrade.md).                                                                                 |
| **Postgres**                             | Base runs `postgres:16-alpine` as one replica on one RWO PVC. See [Database](#database).                                                                                                                                                                              |
| **Your own ingress, DNS and TLS**        | Base ships no ingress controller and no Ingress objects. See [How users reach the platform](#how-users-reach-the-platform).                                                                                                                                           |
| **Outbound internet**                    | LLM providers, image pulls, channel APIs. See [Outbound destinations](#outbound-destinations).                                                                                                                                                                        |

## Sizing

Be careful with any single number:

- **6 CPUs / 10 GB RAM** is the Docker Desktop allocation for the minikube
  evaluation setup ([minikube.md](minikube.md#prerequisites)). It is a local
  evaluation footprint, not a production recommendation.
- The static Deployments in `deploy/base` (18 of them, with no agents running)
  **request** about 0.9 CPU and 2.7 GiB of memory in total. Requests are not
  real usage. `codex-llm-proxy` and `grok-llm-proxy` each request 768Mi even
  though both subscriptions are off by default.
- Most load comes from pods that the controllers create at runtime. These are
  not in `deploy/base`.

What the host-context-controller (HCC) creates for **each agent (Host)**:

| Resource                                     | Namespace  | Default                                                                                 |
| -------------------------------------------- | ---------- | --------------------------------------------------------------------------------------- |
| `mcp-host` Deployment                        | `mcp-host` | 100m CPU / 128Mi requested, 500m / 2Gi limit (`CONTEXT_MAPPER_HOST_RESOURCES_*`)        |
| Service                                      | `mcp-host` |                                                                                         |
| Workspace PVC                                | `mcp-host` | RWO, 10Gi (`CONTEXT_MAPPER_HOST_WORKSPACE_SIZE`)                                        |
| `channel-reader-<host>` Deployment + Service | `channels` | Always created. `replicas: 0` until a CommunicationChannel references the Host, then 1. |

A Host with `spec.desktop` runs the desktop image instead, with a 250m / 256Mi
request and a 1 CPU / 4Gi limit by default (`CONTEXT_MAPPER_DESKTOP_RESOURCES_*`).
McpServers (connectors), workflow coordinator pods, GFS controllers (`gfsc`) and
workspace-files-controllers add their own pods. Size the cluster for the number
of agents and connectors you plan to run, then measure.

## Database

Base runs one Postgres Deployment (`control-postgres` in `control-plane`):
`postgres:16-alpine`, one replica, `strategy: Recreate`, one 5Gi RWO PVC with no
`storageClassName` set. It has no replication, no failover and no scheduled
backup job. Back it up yourself, with the
[backup and restore scripts](control-database-backup.md).

Moving to an external Postgres is **not** one connection string. Several
services read their own Secret, and the provisioning scripts assume the
in-cluster Deployment:

| Consumer                 | Where the DSN comes from                                                             |
| ------------------------ | ------------------------------------------------------------------------------------ |
| control-api              | `CONTROL_API_PG_CONNECTION_STRING` from Secret `control-api-postgres-runtime`        |
| trace-maintenance-worker | `TRACING_MAINTENANCE_PG_CONNECTION_STRING` from `trace-maintenance-postgres-runtime` |
| workflow-recipes         | `POSTGRES_CONNECTION_STRING` from `workflow-recipes-postgres-runtime`                |
| GFS controllers          | Secrets `gfs-controller-db` (writer) and `gfs-controller-reader-db` (reader)         |

- [`provision-control-api-runtime-roles.sh`](../../deploy/scripts/provision-control-api-runtime-roles.sh)
  and [`provision-gfs-db.sh`](../../deploy/scripts/provision-gfs-db.sh) run
  `psql` through `kubectl exec` into `deployment/control-postgres`. With an
  external database you run the equivalent role SQL yourself.
- `run-control-api-db-migration.sh` migrates only that Deployment too. See
  [Migrate an external database](#migrate-an-external-database).
- The [release floor check](#install-order) reads only that Deployment too. With
  an external database and no recorded floor it answers `floor_not_crossed`,
  even for a release that is older than the schema. Do not deploy such a release.
- The GFS NetworkPolicies HCC generates select the Postgres pod by label
  (`app: control-postgres`, `CONTEXT_MAPPER_GFS_POSTGRES_APP_LABEL`).
- `control-api-config` in base also carries a default DSN with the
  `postgres:postgres` credentials. The Secret-sourced env var above takes
  precedence, but do not leave the default credentials in place.

### Migrate an external database

[`run-control-api-db-migration.sh`](../../deploy/scripts/run-control-api-db-migration.sh)
always connects to the in-cluster `control-postgres`, whatever your overlay says.
With an external database run it only with `--check-release-floor`, which migrates
nothing. Without that option it fails, or it migrates a database that no service
uses and records the release floor for it.

What its Job runs is `node dist/migrate.js`, in the control-api image of the release
that you deploy. Run that yourself, once in a first install and once in every
upgrade. It reads from its environment how to connect:

| Variable                                                                             | Value                                                                                                      |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `CONTROL_API_PG_CONNECTION_STRING`                                                   | The connection string of the owner of the database. If it is set, the others are not read                  |
| `CONTROL_API_MIGRATION_PG_HOST`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | The same in parts. All four are required then. Connection options, such as TLS, need the connection string |
| `CONTROL_API_MIGRATION_PG_PORT`                                                      | With the parts, the port. `5432` if it is not set                                                          |

The owner also has to be a superuser of that server: the migrations create the logins
of the services and take the superuser right from them, which PostgreSQL allows only a
superuser to do. The right to create roles is not enough: PostgreSQL 16 then refuses
with `permission denied to alter role`, and the log says `Database migration failed`.

The command needs all other settings of control-api too, so make a Job from your
overlay:

1. Write the connection string of the owner into a file that is not in a git
   checkout, and nothing else. Store it in the cluster:

   ```bash
   kubectl --context "${KCTX:?}" -n control-plane create secret generic control-api-postgres-owner \
     --from-file=connection-string='<file>'
   ```

2. Create the Job, in two blocks that you paste into the same shell. The first one
   reads the settings of control-api from your overlay. It creates nothing:

   ```bash
   unset JOB_API
   JOB_API=$(kubectl kustomize '<your-overlay>' |
     ruby -ryaml -rjson -e 'YAML.load_stream(STDIN.read) { |doc| puts JSON.generate(doc) if doc }' |
     jq -se --arg kctx "${KCTX:?}" '[.[] | select(.kind == "Deployment"
         and .metadata.namespace == "control-plane" and .metadata.name == "control-api")][0]
       .spec.template.spec as $pod
       | $pod.containers[] | select(.name == "control-api") | {
         kctx: $kctx,
         pod: ($pod | {serviceAccountName, imagePullSecrets, nodeSelector, affinity, tolerations,
           topologySpreadConstraints, priorityClassName, securityContext, volumes: [{name: "floor",
             configMap: {name: "control-api-release-floor", optional: true}}]}),
         container: {image, imagePullPolicy, envFrom, resources, securityContext,
           env: [.env[] | select(.name != "CONTROL_API_PG_CONNECTION_STRING"
             and .name != "CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE")]}
       }') && echo 'Read. Now create the Job.'
   ```

   Go on only if it says `Read. Now create the Job.` The Job has the label of
   control-api, so the network rules that let control-api reach your database count
   for it too. It also reads the [release floor](#install-order), as control-api does:

   ```bash
   printf '%s' "${JOB_API:?paste the block above first}" |
     jq --arg kctx "${KCTX:?}" 'if .kctx != $kctx then
       error("KCTX has changed, paste the block above again") else . end | {
       apiVersion: "batch/v1", kind: "Job",
       metadata: {name: "control-api-external-db-migrate", namespace: "control-plane"},
       spec: {backoffLimit: 2, activeDeadlineSeconds: 300, template: {
       metadata: {labels: {app: "control-api", "clerum.io/component": "control-api-db-migrate"}},
       spec: (.pod + {restartPolicy: "Never", containers: [.container + {
         name: "migrate", command: ["node", "dist/migrate.js"],
         volumeMounts: [{name: "floor", mountPath: "/etc/evenfire/control-api-release-floor"}],
         env: (.container.env + [{name: "CONTROL_API_PG_CONNECTION_STRING", valueFrom:
           {secretKeyRef: {name: "control-api-postgres-owner", key: "connection-string"}}}])
       }]})}}
     } | del(.. | nulls)' |
     kubectl --context "${KCTX:?}" create -f - && unset JOB_API
   ```

   When it stops, it creates nothing, and kubectl adds `no objects passed to create`.

3. Wait for it, and read its log:

   ```bash
   kubectl --context "${KCTX:?}" -n control-plane wait --for=condition=complete \
     --timeout=360s job/control-api-external-db-migrate
   kubectl --context "${KCTX:?}" -n control-plane logs job/control-api-external-db-migrate
   ```

   Go on only if the log says `Database migration complete`. Otherwise solve the
   error that it names, delete the Job, and paste both blocks again. A second run on a
   migrated database changes nothing. If it says `authority_unverifiable` and that the
   database is empty, check first that the connection string names the right database:
   the release floor says that this deployment has unified accounts already.

4. Delete the Job, the Secret and your file. The last two hold the password of the
   owner:

   ```bash
   kubectl --context "${KCTX:?}" -n control-plane delete \
     job/control-api-external-db-migrate secret/control-api-postgres-owner
   ```

5. [Record the release floor by hand](identity-migration.md#record-the-release-floor-for-an-external-database).
   In an upgrade, apply your overlay only after that.

### Serve with the restricted logins

The migrations connect as the Postgres owner. control-api and workflow-recipes
do not need that login: `provision-control-api-runtime-roles.sh` gives them
`control_api_runtime` and `workflow_recipes_runtime`, which can read and write
rows but cannot change the schema or the audit triggers.

With `CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE` set to `"true"`, both services
refuse to start when their login is a superuser, owns `public.users` or has the
rights of its owner, and when they cannot find that out. Base leaves it unset,
and then they only log a warning. `"false"` means the same as unset. Any other
value, such as `"yes"`, stops the start.

The check looks at nothing else. It does not see:

- other rights of the login, such as `CREATEROLE`, `REPLICATION`, `BYPASSRLS`
  or a membership in a `pg_*` role;
- the separate connections that control-api opens when you set
  `TRACING_INGEST_PG_CONNECTION_STRING` or `TRACING_READ_PG_CONNECTION_STRING`.
  Base sets neither. If you do, use a restricted login there too.

Set the flag in your overlay, once per service:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: control-api # and the same for workflow-recipes
  namespace: control-plane
spec:
  template:
    spec:
      containers:
        - name: control-api # workflow-recipes
          env:
            - name: CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE
              value: 'true'
```

Do not put it in `control-api-config`. The migration Job reads that ConfigMap
too, and it has to connect as the owner.

**On an installation that already runs, check the logins first.** A service
that still connects as the owner stops starting when you set the flag. This
command connects once with the settings of each running service and asks
Postgres about the login. It changes nothing. It prints role names, `true` or
`false`, or an error code, and never a password, a host or a connection string:

```bash
for app in control-api workflow-recipes; do
  echo "$app"
  kubectl --context "${KCTX:?set it first}" -n control-plane exec "deployment/$app" -c "$app" -- node -e '
  process.env.LOG_LEVEL = "silent"
  const finish = (error, row) => {
    console.log(JSON.stringify(row || { error: error?.code || "no code" }))
    process.exit()
  }
  process.on("uncaughtException", error => finish(error))
  const db = require("./dist/db")
  const client = new (require("pg").Client)(db.pool
    ? db.pool.options
    : db.createPoolConfig(require("./dist/config").loadConfig().db))
  client.on("error", finish)
  client.connect().then(() => client.query(
    `SELECT session_user, current_user, bool_or(r.rolsuper) AS superuser,
      bool_or(pg_has_role(r.oid, t.relowner, $1)) AS owner_rights
    FROM pg_roles r LEFT JOIN pg_class t ON t.oid = to_regclass($2)
    WHERE r.rolname IN (session_user, current_user)`,
    ["MEMBER", "public.users"]
  )).then(result => finish(null, result.rows[0]))'
done
```

Both services must answer `"superuser":false` and `"owner_rights":false`:

```text
control-api
{"session_user":"control_api_runtime","current_user":"control_api_runtime","superuser":false,"owner_rights":false}
workflow-recipes
{"session_user":"workflow_recipes_runtime","current_user":"workflow_recipes_runtime","superuser":false,"owner_rights":false}
```

`"owner_rights":null` means that this database has no `public.users`. An
`error` means that the check got no answer about the login. It gives the
Postgres or network error code; `no code` is usually a timeout.

The answer is about the running pods, and a pod keeps the login that it started
with. If its Secret changed later, the next pod can use another login. This
prints only times, and only for the pods of the Deployment, not for the pod of
the migration Job:

```bash
for app in control-api workflow-recipes; do
  echo "$app"
  kubectl --context "${KCTX:?set it first}" -n control-plane get secret "$app-postgres-runtime" \
    -o jsonpath='{range .metadata.managedFields[*]}Secret changed {.time}{"\n"}{end}'
  kubectl --context "$KCTX" -n control-plane get pods -l "app=$app,pod-template-hash" \
    -o jsonpath='{range .items[*]}Pod started {.status.startTime}{"\n"}{end}'
done
```

If a Secret changed after its pod started, restart that Deployment while the
flag is still unset, and run the login check again.

The logs show the same after an upgrade, while the flag is still unset: a
service that connects as the owner logs `serving_role_is_owner` once at start.

**To move to the restricted logins**, find out first which database the
services use. The two scripts of [install step 5](#install-order) work only on
the in-cluster `control-postgres`. Used with an external database, they can
leave the services on an empty one.

1. Ask each Secret whether it points to the in-cluster database. Under the name
   of each, this prints only `1` or `0`:

   ```bash
   {
     : "${KCTX:?set it first}"
     for secret in control-api-postgres-runtime workflow-recipes-postgres-runtime trace-maintenance-postgres-runtime; do
       echo "$secret in $KCTX"
       kubectl --context "$KCTX" -n control-plane get secret "$secret" -o jsonpath='{.data.connection-string}' |
         base64 -d | grep -Ec '@control-postgres\.control-plane\.svc\.cluster\.local:5432/profiles$'
     done
   }
   ```

   `1` means the in-cluster database, unless you changed the Service
   `control-postgres` to point elsewhere. `0` means another host, port or
   database name, a connection string with options, or an empty Secret. Find
   out which of these it is before you go on.

2. Save the current values, in a folder that is not in a git checkout. Each file is
   named `<secret>.<context>.json`, so that a value from one cluster is never used for
   another. A `/` in the context becomes `_`. A value that is already saved is kept.
   The files contain passwords: delete them when all services run again.

   ```bash
   {
     : "${KCTX:?set it first}"
     for secret in control-api-postgres-runtime workflow-recipes-postgres-runtime trace-maintenance-postgres-runtime; do
       file="$secret.${KCTX//\//_}.json"
       test -s "$file" || (umask 077 && kubectl --context "$KCTX" -n control-plane get secret "$secret" -o go-template='{{with .data}}{{with index . "connection-string"}}{"data":{"connection-string":"{{.}}"}}{{end}}{{end}}' > "$file")
       test -s "$file" && echo "saved: $file" || echo "NOT saved: $secret has no value, or the error above"
     done
   }
   ```

   This puts a value back. Write the name of the Secret into the block before you
   paste it, and stay in the same folder:

   ```bash
   {
     : "${KCTX:?set it first}"
     name='<name of the Secret to put back>'
     file="$name.${KCTX//\//_}.json"
     if test -s "$file"; then
       kubectl --context "$KCTX" -n control-plane patch secret "$name" --type=merge --patch-file "$file"
     else
       echo "STOP: nothing was changed. This folder has no $file."
     fi
   }
   ```

3. **In-cluster database:** run both scripts of install step 5, then restart
   control-api, workflow-recipes and trace-maintenance-worker. If
   `provision-control-api-runtime-roles.sh` stops with
   `contains an invalid runtime DSN`, the Secret it names holds another login,
   host, database or password format. Only if that Secret answered `1` in step
   1, remove the value and run the script again. Write the name of that Secret
   into the block before you paste it. Without the saved file of step 2 the block
   removes nothing, because the value could then not be put back:

   ```bash
   {
     : "${KCTX:?set it first}"
     name='<name of the Secret that the script named>'
     file="$name.${KCTX//\//_}.json"
     if test -s "$file"; then
       kubectl --context "$KCTX" -n control-plane patch secret "$name" \
         --type=json -p '[{"op":"remove","path":"/data/connection-string"}]'
     else
       echo "STOP: nothing was removed. This folder has no $file: go to the folder of step 2, or do step 2 first."
     fi
   }
   ```

4. **External database, or another database name:** do not run the two scripts,
   and do not remove anything from the Secrets. The control-api migrations
   create the three roles with their rights, but without a password. Set one for
   each in your database, in `psql` as the owner:

   ```text
   \password control_api_runtime
   \password workflow_recipes_runtime
   \password trace_maintenance_runtime
   ```

   If a role is missing, the migrations have not run in that database. Then
   write the new connection strings yourself into the key `connection-string`
   of `control-api-postgres-runtime`, `workflow-recipes-postgres-runtime` and
   `trace-maintenance-postgres-runtime`, and restart control-api,
   workflow-recipes and trace-maintenance-worker. Use a patch file, as in step
   2, so that the passwords do not end up in your shell history.

5. Run the login check above again before you set the flag.

| Start error or warning    | Meaning                                                                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serving_role_is_owner`   | The login is a superuser, owns `public.users`, or has the rights of its owner. The message names the login and the reason.                                                      |
| `serving_role_unreadable` | The check could not be made. The message gives the Postgres or network error code or `timeout`, or says that `public.users` is missing because the migrations have not run yet. |

## How users reach the platform

Base ships no ingress controller, no Ingress objects and no TLS. Minikube uses
`kubectl port-forward`. On a real cluster you bring your own ingress and
certificates for these Services:

| Who                            | Service (namespace, port)                         | Notes                                                                                                          |
| ------------------------------ | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Administrators                 | `control-ui` (`control-plane`, 3000)              | [Control UI](../surfaces/control-ui.md)                                                                        |
| Members                        | `profile-ui` and `external-rest-api` (`profiles`) | Sign-in, invitations, Desktop App API                                                                          |
| Desktop App                    | `rpc-proxy` (`rpc-proxy`, 8094)                   | JWT-authenticated chat and streaming                                                                           |
| Slack, Teams, webhook triggers | `webhook-proxy` (`webhook-ingress`, 8095)         | Inbound only if you use them. See [Slack](../how-to/connect-slack.md) and [Teams](../how-to/connect-teams.md). |

**The NetworkPolicies decide which ingress works.** Base admits public traffic
to `control-ui`, `profile-ui`, `external-rest-api`, `rpc-proxy` and
`webhook-proxy` only from pods
labeled `app: cloudflared` in a namespace named `ingress`. That matches the
optional Cloudflare Tunnel stack in [`deploy/base/ingress`](../../deploy/base/ingress),
which `deploy/base/kustomization.yaml` deliberately does not include. To use it,
add `../../base/ingress` (or your path to it) to your overlay and supply the
tunnel credentials Secret yourself. To use any other ingress controller, either
run it so it matches those selectors or patch those NetworkPolicies in your
overlay. That ingress must set the real client address, without a port, as the
last `X-Forwarded-For` entry: `webhook-proxy` counts its per-client limits by
that entry. If the last entry is a proxy of yours, all clients share one limit.
With [unified accounts](releases-and-upgrades.md#unified-account-schema) the
password sign-in to the Control UI depends on that entry too: `control-api` admits
five attempts a minute for each address, in one count with Profile UI and the
Desktop App. If the entry is a proxy of yours, five attempts by anybody close this
sign-in for all administrators until the next minute.

**Rate-limit the webhook hostname at the edge.** `webhook-proxy` forwards the
Slack, Teams and Telegram callbacks (`/webhooks/slack/<target>`,
`/webhooks/teams/<target>` and `/webhooks/telegram`) to the workflow approval
reader. Before it forwards a callback, `webhook-proxy` counts it against its
per-pod limits for the client address
(`WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE` and
`WEBHOOK_PROXY_TARGET_RATE_LIMIT_PER_MINUTE`, see the
[webhook-proxy README](../../webhook-proxy/README.md)). The reader keeps a
request budget only for requests that passed provider authentication. Nothing
in the platform bounds the total rate of unauthenticated requests spread over
many client addresses, and base ships no Ingress. An unauthenticated Slack
request with a current timestamp still costs control-api up to two Kubernetes
reads before its signature is refused, and a Teams request up to one. We
recommend a rate-limiting rule at your edge for the `/webhooks/`
path prefix of the webhook hostname. With the Cloudflare Tunnel stack above,
that is a Cloudflare rate-limiting rule on that hostname and prefix. Size it
well above the callback rate of your Slack, Teams and Telegram traffic.

Then point the platform at your public URLs. In base and the minikube configs
these are unset or `127.0.0.1`/`localhost` values that only work with
port-forwards; set them in your overlay:

| Variable                                                                                                                              | Where                |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `CONTROL_API_CONTROL_UI_BASE_URL`                                                                                                     | `control-api-config` |
| `CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL`, `CONTROL_API_DESKTOP_EXTERNAL_REST_API_BASE_URL`, `CONTROL_API_DESKTOP_RPC_PROXY_BASE_URL` | `control-api-config` |
| `EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL`                                                                                       | `external-rest-api`  |
| `CONTROL_API_OAUTH_CALLBACK_BASE_URL`                                                                                                 | `control-api-config` |
| `RPC_PROXY_CORS_ORIGIN`, `RPC_PROXY_OAUTH_CALLBACK_BASE_URL`                                                                          | `rpc-proxy-config`   |

With [unified accounts](releases-and-upgrades.md#unified-account-schema),
administrators can sign in to Control UI through the identity provider of the
members. An installation from before them [switches once](unified-accounts.md). Without
them nothing here applies. The button needs the member sign-in to be on, and
`CONTROL_API_CONTROL_UI_BASE_URL` set to the public `https` origin of Control UI.
Register `<that origin>/api/oidc/callback` at the provider as a second redirect
URI, beside the one of Profile UI. Your ingress has to send every path of the
Control UI host to `control-ui`, `/api/oidc/*` too. See
[Administrators of Control UI](../../control-api/README.md#administrators-of-control-ui).

Sign-in with Google goes through OIDC. The earlier sign-in with a Google ID token
is no longer available: see
[Google ID token sign-in removed](releases-and-upgrades.md#google-id-token-sign-in-removed).

host-context-controller and workflow-recipes read `CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL` from
`control-api-config` and forward it, as the origin for EvenDrive web links, to the mcp-host pods they
create (`MCP_HOST_PROFILE_UI_BASE_URL`). Alongside it they forward a loopback flag only from
`HCC_MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI` / `WRC_ALLOW_LOOPBACK_PROFILE_UI`, which only the minikube
overlays set, as `MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI`. workflow-recipes also forwards the same origin
to a coordinator that publishes to EvenDrive, as `EVENFIRE_WORKFLOW_PROFILE_UI_BASE_URL`, and the
loopback flag as `EVENFIRE_WORKFLOW_ALLOW_LOOPBACK_PROFILE_UI` only when
`WRC_ALLOW_LOOPBACK_PROFILE_UI` is exactly `true`. A coordinator without `spec.gfs.publishTargets`
does not receive either variable. The controllers validate neither value: whatever consumes them in
the pod must treat a local-only origin, one that only reaches the machine opening the link, as
unconfigured unless that flag reaches it. That covers more than the obvious hosts: for example any
`*.localhost` name, all of `127.0.0.0/8` and `0.0.0.0/8`, not just `127.0.0.1`, `::1` and
`localhost`. Do not set those flags in your overlay; set the profile-ui URL instead. Because base
ships a loopback value, the first rollout of a host-context-controller and workflow-recipes that
forward it restarts every Host pod, recreates the eager Plugin Workload SDK mcp-host pods, and
recreates a coordinator whose spec gains the origin.

After a publish, that coordinator logs `Workflow outputs published to EvenDrive` (the file is not
written onto the WorkflowRecipe status). See
[Global File System (`spec.gfs`)](../crds/workflowrecipe.md#320-global-file-system-specgfs).

In the pod they arrive as `MCP_HOST_PROFILE_UI_BASE_URL` and `MCP_HOST_ALLOW_LOOPBACK_PROFILE_UI`.
host-context-controller and workflow-recipes govern both: do not put either in `mcp-host-config`.
host-context-controller loads that ConfigMap into every Host pod it creates, including those it sends no
origin to, so a value there bypasses the controllers (workflow-recipes pods do not load it). With a usable
origin, mcp-host adds a `webLink` next to each `gfsUri` in EvenDrive tool results (listings excepted). In
agent turns it also tells the model to cite those links and only those.
Workflow steps receive the same links in their tool results but not that instruction. An invalid value, or
a local-only one without the flag, is ignored with a warning at startup, and the Host behaves as if none
was set.

Both controllers read `CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL` when their container starts, and nothing
restarts them when `control-api-config` changes. After changing that key later (for example, a new
domain), restart host-context-controller and workflow-recipes, or the mcp-host pods — and any
coordinator that publishes to EvenDrive — keep receiving the old value. That restart in turn restarts
every Host pod and recreates the eager Plugin Workload SDK mcp-host pods and those coordinators,
because the value is part of their pod spec.

Set `CONTROL_API_OAUTH_CALLBACK_BASE_URL` and `RPC_PROXY_OAUTH_CALLBACK_BASE_URL`
to the same public origin, with no path or trailing slash. If you use OAuth
connectors, also set `MCP_OAUTH_BROKER_ENABLED: "true"` in `control-api-config`.
Base leaves it off, and without it the agent asks for consent forever even after
the user authorizes. See [OAuth connectors](../how-to/connect-oauth-connector.md).

Do not set `CONTROL_API_ALLOW_LOOPBACK_PROFILE_UI` in production. Only the
minikube overlays set it (`"true"`), because their Profile UI lives at
`127.0.0.1`. Without it, a `CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL` that only
the opening machine can reach (for example `127.0.0.0/8`, `localhost`,
`*.localhost` or `0.0.0.0`) makes `GET /api/v1/gfs/links` answer
`503 profile_ui_base_unconfigured`, so no share link is produced for it.
Setting a public `CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL` is the fix.

`EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL` is an `env` entry on the
`external-rest-api` Deployment (namespace `profiles`), not a `control-api-config`
key: that ConfigMap lives in `control-plane` and a Pod cannot read a ConfigMap
from another namespace. It **must** be the same origin as
`CONTROL_API_DESKTOP_PROFILE_UI_BASE_URL`, and nothing in your overlay keeps
the two in sync for you. If they diverge, the Desktop App opens share links and
Account and social-channel links on the Profile UI of
`EXTERNAL_REST_API_DESKTOP_PROFILE_UI_BASE_URL`, while the links that
control-api (invitations, EvenDrive links), the agents' mcp-host pods and
workflow recipes build point at the one in `control-api-config`, so the same
user lands on two different Profile UIs. If you also set
`CLERUM_PROFILE_UI_URL` in `clerum-channel-reader-config` (namespace
`channels`, optional: the link in the notice sent to an unverified Slack
sender), use that same origin too. On a local Minikube branch profile the
deploy scripts generate all three from the branch's own Profile UI port
(`deploy/overlays/minikube/patches/profile-ui-origin.yaml` for control-api-config
and the channel-reader config, and a rewrite of the external-rest-api
Deployment right after each overlay apply, together with
`EXTERNAL_REST_API_PUBLIC_BASE_URL` and `EXTERNAL_REST_API_DESKTOP_RPC_PROXY_BASE_URL`
for the branch's forwarded ports). external-rest-api publishes it as
`profileUiBaseUrl` in `GET /api/v1/desktop/environment`, and the Desktop App
uses it for EvenDrive share links, **Forgot password**, profile settings
(Account and the social-channel **Manage** buttons), and sandbox app links.
The app stores the origin it accepts in
`<userData>/runtime-configs/profile-origins.json` and does not wait on the
request. Base leaves the variable unset. Unset or blank, an `https` public REST
host that starts with `api.` is published as `profile.` plus the remainder of
that host, with the same port and no path (`https://api.example.com` publishes
`https://profile.example.com`). Hosted dev and prod follow that convention.
A loopback public REST, a plain `http`
public REST, and any host that does not start with `api.` still publish
`profileUiBaseUrl: null`. Any other explicit value that is not an `http(s)`
origin without credentials, path, query or fragment also publishes `null` and
logs one warning at startup; that invalid value is not replaced by the
`api.` rewrite. Set the variable explicitly when Profile UI is not on
`profile.` plus the REST host. A published `null`, or a value the Desktop App
refuses, drops the stored origin. With no stored origin, the Desktop App
derives the same `api.` rewrite for the server it is connected to. It does not
open a Profile UI origin stored for that email on the registration hub, and it
does not substitute another environment's hostname. A response that omits the
field (an older server during a rollout) leaves the stored origin in place. See
[Profile UI origin](../surfaces/desktop-app.md#profile-ui-origin).

The server accepts any `http(s)` origin, but the Desktop App keeps only the
ones it can safely put in a shared link, and treats any other value as `null`
(it drops the origin it had stored, and nothing is logged on the server):

- When it reaches external-rest-api on a loopback address (a port-forward),
  it keeps only a loopback origin: `localhost`, `127.0.0.1` or `[::1]`.
- Otherwise it keeps only an `https` origin whose host is not local to the
  machine that opens the link: not `localhost` or `*.localhost`, not
  `127.0.0.0/8` or `0.0.0.0/8` (also IPv4-mapped), not `[::1]` or `[::]`, and
  not a hosts-file loopback alias such as `localhost.localdomain`.

In production, set it to the public `https` origin of Profile UI.

`RPC_PROXY_MCP_SERVER_NAMESPACE` (base Deployment `env`, default `mcp-server`
when unset) names the namespace of the MCP servers for rpc-proxy. If you move the
MCP servers, set it to the same value as control-api's
`CONTROL_API_MCP_SERVERS_NAMESPACE`.

`MCP_HOST_ACTIVITY_MAX_EVENT_BYTES` (default `2048`) caps one Host activity
event. rpc-proxy reads the same variable to size the activity frames it relays,
so if you change it, set the same value on the Host and on rpc-proxy.

## Outbound destinations

The NetworkPolicies are port and CIDR rules, not hostname rules. Agent pods
(`mcp-host`) may reach any **public** address on TCP 80 and 443; private,
link-local, metadata, carrier-grade NAT and reserved ranges are excluded
([`deploy/base/public-egress-exceptions.yaml`](../../deploy/base/public-egress-exceptions.yaml)).
Connector (McpServer) egress is generated per server from its
`egressBindings`; `exact-host` is the default and a `cidr` binding cannot name
a private range ([McpServer reference](../crds/mcpserver.md#egress-bindings)).

If you run a perimeter firewall, these are the destinations the platform uses:

| Destination                                     | Used by                              | When                                                                                                                                                                          |
| ----------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Your LLM provider's API                         | `mcp-host`, workflow pods            | Always. Each provider has a fixed endpoint; see [LLM providers](../llm-providers/README.md).                                                                                  |
| `ghcr.io`                                       | Nodes (image pulls)                  | When you run release images                                                                                                                                                   |
| Telegram Bot API                                | `channel-reader-<host>`              | Telegram channels. The reader polls outbound; no inbound webhook is needed.                                                                                                   |
| `login.microsoftonline.com`, Bot Framework APIs | `channel-reader-<host>`, control-api | Teams channels (plus inbound to `webhook-proxy`)                                                                                                                              |
| `graph.microsoft.com`                           | control-api                          | Teams channels whose app has the permission `ChannelMessage.Read.Group`; see [Connect Teams](../how-to/connect-teams.md#let-the-bot-receive-messages-that-do-not-mention-it). |
| Slack API                                       | `channel-reader-<host>`              | Slack channels (plus inbound to `webhook-proxy`)                                                                                                                              |
| OAuth providers                                 | control-api                          | [OAuth connectors](../how-to/connect-oauth-connector.md)                                                                                                                      |
| `registry.evenfire.ai`                          | control-api, workflow-recipes        | Optional. Only if you set `CLERUM_REGISTRY_URL`; see [connect to the registry](../how-to/connect-to-registry.md).                                                             |
| `registration.evenfire.ai`                      | control-api                          | Only with `CONTROL_API_MEMBER_REGISTRATION_MODE=hosted`. See [member invitations](../how-to/member-invitations-self-hosted.md).                                               |

## Write your overlay

Your overlay lists `deploy/base` as a resource and adds what base leaves out.
Use [`deploy/overlays/minikube/kustomization.yaml`](../../deploy/overlays/minikube/kustomization.yaml)
as the reference.

**Images.** Base refers to images by local `clerum/<name>` names. Add the
[`deploy/components/ghcr-images`](../../deploy/components/ghcr-images/kustomization.yaml)
component, which rewrites them to `ghcr.io/evenfire-ai/<name>` at the release
tag of the commit you check out, including the image references HCC and
workflow-recipes inject into the pods they create. Images are built for
`linux/amd64` and `linux/arm64`. See
[releases and upgrades](releases-and-upgrades.md#your-own-cluster) for pinning
and digests. Two HCC image settings are **not** covered by the component and
default to local names:

| HCC env var                    | Default                          | Set it when                                                                                                               |
| ------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `CONTEXT_MAPPER_GFSC_IMAGE`    | `clerum/gfs-controller:test`     | Always. A GlobalFileSystem uses it, and the [switch to unified accounts](unified-accounts.md) needs it as a plain `value` |
| `CONTEXT_MAPPER_DESKTOP_IMAGE` | `clerum/mcp-host-desktop:latest` | Any Host sets `spec.desktop`                                                                                              |

**ConfigMaps base does not define.** HCC mounts `mcp-host-config` into every
agent pod with `envFrom`, and `rpc-proxy` reads `rpc-proxy-config`. Neither is
in base; without them those pods fail to start. Copy the minikube versions
([`mcp-host-config.yaml`](../../deploy/overlays/minikube/configmaps/mcp-host-config.yaml),
[`rpc-proxy-config.yaml`](../../deploy/overlays/minikube/configmaps/rpc-proxy-config.yaml))
and replace their values. In `mcp-host-config`, `HCC_AUTHORITY_MAX_STALENESS_MS`
must satisfy the
[mcp-host authority staleness floor](releases-and-upgrades.md#mcp-host-authority-staleness-floor)
or every Host refuses to start. The minikube `rpc-proxy-config` contains fixed
development secrets (`RPC_PROXY_DESKTOP_COOKIE_SECRET`,
`RPC_PROXY_DESKTOP_API_TOKEN`, `RPC_PROXY_SANDBOX_UI_COOKIE_SECRET`) and
localhost URLs. Many features are off in base and on in minikube; decide each
one with [the configuration reference](../reference/configuration.md) instead
of copying minikube's choices.

**Environment-specific values base hard-codes or leaves unset.**

| Setting                                                                             | Base value        | What to do                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API server `cidr` in `allow-k8s-api-egress-control-plane`, `-mcp-host`, `-channels` | `10.109.0.1/32`   | Patch to your API server endpoint IP (`kubectl --context "$KCTX" get endpoints kubernetes -n default`). The minikube template [`k8s-api-ip.yaml.template`](../../deploy/overlays/minikube/patches/k8s-api-ip.yaml.template) explains why this is an `ipBlock`. |
| `CONTEXT_MAPPER_HOST_WORKSPACE_STORAGE_CLASS` (HCC)                                 | unset             | Unset uses your cluster's default StorageClass. Set a block StorageClass to choose another one, for example `do-block-storage-retain` on DigitalOcean to keep `Retain`.                                                                                        |
| `storageClassName` on `control-postgres-data` and `clerum-workflow-output`          | unset             | Patch, or rely on your default StorageClass.                                                                                                                                                                                                                   |
| `CONTEXT_MAPPER_HOST_IMAGE_PULL_SECRET` (HCC)                                       | unset (no Secret) | Name your pull Secret in `mcp-host` if your Host images need one.                                                                                                                                                                                              |
| `CONTEXT_MAPPER_WFC_IMAGE_PULL_SECRET` (HCC)                                        | unset (no Secret) | Name your pull Secret in `mcp-host` if your workspace-files-controller image needs one; without it that Deployment ends in `ImagePullBackOff` on a private registry.                                                                                           |
| `CONTEXT_MAPPER_ENFORCE_IMAGE_ALLOWLIST` (HCC)                                      | `"false"` (audit) | Set `"true"`, and narrow `CONTEXT_MAPPER_ALLOWED_IMAGE_PREFIXES` (base includes `clerum/`).                                                                                                                                                                    |
| `CONTROL_API_ENFORCE_IMAGE_ALLOWLIST` (control-api)                                 | `"false"` (audit) | Set `"true"` so control-api refuses non-allowlisted connector images up front, not only HCC at reconcile.                                                                                                                                                      |
| `CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE` (control-api and workflow-recipes)         | unset (warning)   | Set `"true"` on both containers, so that neither serves with an owner login. See [Serve with the restricted logins](#serve-with-the-restricted-logins).                                                                                                        |

For a read-only check of API-server and DNS egress before you rely on
enforcement, see [`deploy/scripts/np-enforce-preflight.sh`](../../deploy/scripts/np-enforce-preflight.sh).
It was written for GKE; read it before you run it elsewhere.

## Install order

The RPC Proxy → MCP Host edge has one protocol, `signed-assertion-v1`, with no
transitional mode. control-api signs a short-lived edge assertion (RS256, at most
300 seconds) with the RPC signing key it already holds
(`CONTROL_API_RPC_JWT_PRIVATE_KEY`), RPC Proxy forwards it as
`x-clerum-edge-assertion`, and each MCP Host verifies it with the RPC public key
(`CLERUM_AUTH_JWT_PUBLIC_KEY`). No extra secret is needed.

- **Before the upgrade: RBAC and the HCC env.**
  - HCC reads `deployment/rpc-proxy` (`get deployments`) and lists its pods
    (`list pods`) in namespace `rpc-proxy` before every Host create or
    template move. The rules are in `deploy/base/rpc-proxy/rbac.yaml`. If your
    CD strips Roles from the overlay apply, run
    [`deploy/scripts/bootstrap-rbac.sh`](../../deploy/scripts/bootstrap-rbac.sh)
    with an admin kubeconfig before HCC rolls out:

    ```bash
    CONTEXT="$KCTX" CONFIRM=yes bash deploy/scripts/bootstrap-rbac.sh
    ```

    The script applies every `rbac.yaml`, `clusterroles.yaml` and
    `clusterrolebindings.yaml` under `deploy/base`, not only the RPC Proxy
    Role. Always pass `CONTEXT`: without it the script applies to the current
    kubeconfig context and asks for no confirmation. With `CONTEXT` set, it
    refuses a context whose name contains `clerum` (and none of `example-dev`,
    `clerum-test`, `minikube` or `kind`) unless `CONFIRM=yes`. Without these
    rules the read is refused and HCC creates and wakes no Host. Check with:

    ```bash
    kubectl --context "$KCTX" auth can-i get deployments/rpc-proxy -n rpc-proxy \
      --as=system:serviceaccount:control-plane:host-context-controller
    kubectl --context "$KCTX" auth can-i list pods -n rpc-proxy \
      --as=system:serviceaccount:control-plane:host-context-controller
    ```

    When the barrier blocks, HCC logs `RpcProxyEdgeCohortBarrierError`. Its
    message has one of two forms:
    - `RPC Proxy edge protocol cohort cannot be read`: a read failed. The
      message names the read (`reading Deployment "rpc-proxy"` or
      `listing pods "app=rpc-proxy"`), the namespace, and `HTTP <status>`, or
      `no HTTP status` when the API server returned none (timeout, network
      error). Two statuses add a hint:
      - `HTTP 403` on either read: the rules above are missing. The message
        names the Role, RoleBinding and ServiceAccount; apply them as above.
      - `HTTP 404` on the Deployment read: no RPC Proxy Deployment in that
        namespace. Check `CONTEXT_MAPPER_RPC_PROXY_NAMESPACE`.

      Any other status and `no HTTP status` add no hint.

    - `is not fully on signed-assertion-v1`: the RPC Proxy rollout has not
      finished. The message lists what blocks it (generation not observed,
      template label, or the unlabelled pods by name). HCC retries on the next
      reconcile of the Host.

  - Each Host's channel-reader now runs as its own ServiceAccount,
    `channel-reader-<host>`, in the channels namespace. HCC creates and
    deletes that ServiceAccount, and creates, updates and deletes a Role and
    RoleBinding of the same name. The Role grants `list` and `watch` on CommunicationChannels and
    `get` on only the own credentials Secret of each of the Host's
    CommunicationChannels, `cc-<channel-name>-credentials` (`resourceNames`).
    HCC also writes a `SecretResolved` condition to each
    CommunicationChannel's status, which Control UI shows as the channel's
    credentials state. With this release the channel-reader can no longer read
    the credentials of a CommunicationChannel that names another Secret: find
    and repair those first, see
    [Per-Host channel-reader RBAC](releases-and-upgrades.md#per-host-channel-reader-rbac).
    Before HCC rolls out, in this order:
    1. Run the release-floor check of [step 4](#install-order) below. Only if
       it exits 0, apply the CRDs, so the CommunicationChannel schema keeps
       `status`:

       ```bash
       kubectl --context "$KCTX" apply -f ./charts/clerum-crds/crds/
       ```

    2. Apply the HCC channels Role (`host-context-controller-channels-runtime`
       in `deploy/base/channels/rbac.yaml`). It gains `get`, `list`, `create`
       and `delete` on `serviceaccounts`, `roles` and `rolebindings`, `update`
       on `roles` and `rolebindings`, and `get` and `patch` on
       `communicationchannels/status`. Run
       `deploy/scripts/bootstrap-rbac.sh` as above. Check with:

       ```bash
       for r in serviceaccounts roles.rbac.authorization.k8s.io rolebindings.rbac.authorization.k8s.io; do
         kubectl --context "$KCTX" auth can-i create "$r" -n channels \
           --as=system:serviceaccount:control-plane:host-context-controller
       done
       kubectl --context "$KCTX" auth can-i patch communicationchannels.clerum.io \
         --subresource=status -n channels \
         --as=system:serviceaccount:control-plane:host-context-controller
       ```

    3. Roll out the channel-reader image of this release together with or
       before the new HCC image. HCC creates the reader Deployments, so the
       image is the `CONTEXT_MAPPER_CHANNEL_READER_IMAGE` value on the HCC
       Deployment; when it is unset, HCC uses the default built into its own
       image. An older channel-reader stops every channel
       of its Host when it is refused one CommunicationChannel's Secret; this
       release's channel-reader leaves that channel out, logs it, and serves
       the others.

    If HCC rolls out before step 2, every reader ServiceAccount, Role and
    RoleBinding call in the channels namespace answers 403 until the Role is
    applied. The HCC log has the error and HCC records
    `channel_reader_reconcile_failed`; no new reader Deployment is created,
    none is scaled or rolled, and a credential rotation is logged but not
    rolled out. Host deletes and the orphan sweep fail on the same 403 after
    their other deletes ran, and HCC retries them. A missing Host Secret is
    reported as a reconcile exception instead of `SecretNotFound`. Reader pods
    that are already running keep the shared ServiceAccount and keep serving.
    If the `communicationchannels/status` rule is missing, HCC logs each
    refused status write and the reader result is unchanged. If the CRD is
    still the previous one, the API server drops the status, so the Control
    UI credentials badge stays `Unknown`.

  - HCC refuses to start unless
    `CONTEXT_MAPPER_HOST_RPC_PROXY_EDGE_PROTOCOL=signed-assertion-v1`.
    `deploy/base/control-plane/host-context-controller.yaml` sets it. An
    install that renders the HCC env, the RPC Proxy pod template or the Roles
    from its own copy of the manifests must refresh that copy at a base that
    contains this release before it ships the new HCC image.

- **Upgrade order:** control-api, then RPC Proxy, then HCC and the Hosts. HCC
  creates no Host Deployment, and moves no Host pod template onto
  `clerum.io/rpc-proxy-edge-protocol=signed-assertion-v1`, until the whole RPC
  Proxy pod cohort carries that label. A held Host Deployment that keeps its
  old pod template (only its replicas change) is updated without that wait.
  Suspending a Host that still has its old template also moves the template,
  so that suspension waits too; HCC retries it on its next reconcile of the
  Host (`CONTEXT_MAPPER_HOST_RESYNC_SEC`, default 300 seconds).
- **Rollback order:** HCC and the Hosts first, then RPC Proxy, then control-api.
  RPC Proxy may stop forwarding the assertion only after no Host requires it.
  A pipeline that applies the whole previous release at once, or control-api
  first, does not follow this order and cuts Desktop → Host traffic twice:
  while control-api is old and RPC Proxy is new, every Host route request
  that control-api authorizes under V1 authority answers 503
  `authority_unavailable` because control-api returns no edge assertion
  (with `CONTROL_API_USER_ACCESS_ACTION_CONTEXT_V2` unset that is every Host
  route except session search, which is V2-only and answers 403 as before)
  (RPC Proxy logs `control-api answered the host resolve without an edge
assertion`); while RPC Proxy is old and
  the Hosts are new, every Host answers 401 until HCC has replaced them all.
  Roll back by hand in this order: HCC, wait until the label check below
  lists nothing, then RPC Proxy, then control-api.
  - If you already deleted the retired shared channel-reader RBAC objects,
    re-apply them before you roll HCC back. **Retired shared channel-reader
    RBAC** below says how, and which file not to apply whole.
  - After HCC rolls back, ignore the `SecretResolved` condition on
    CommunicationChannels. An earlier HCC does not write it, so the last value
    stays: a channel can still read `SecretFound`, and Control UI can still show
    **Credentials ready**, after its Secret is gone. HCC of this release
    corrects the conditions when it runs again.
  - Roll HCC back to its previous Deployment revision, which restores image,
    env and labels together:
    `kubectl --context "$KCTX" -n control-plane rollout undo deployment/host-context-controller --to-revision=<n>`.
    Released HCC versions up to v0.12.1 do not read
    `CONTEXT_MAPPER_HOST_RPC_PROXY_EDGE_PROTOCOL`. A `dev` build from before
    this release accepts only `legacy-headers` or `dedicated-header-v1` and
    refuses `signed-assertion-v1` at start, so an image-only rollback to such
    a build leaves no HCC running (one replica, `Recreate` strategy).
  - Roll RPC Proxy back only after this lists nothing:

    ```bash
    kubectl --context "$KCTX" -n mcp-host get deployments,pods \
      -l 'clerum.io/managed-by=host-context-controller,clerum.io/host,clerum.io/rpc-proxy-edge-protocol=signed-assertion-v1'
    ```

    This is the label part of the gate the Minikube wrapper enforces
    (`host_cohort_unsigned` in `scripts/minikube/rpc-proxy-edge-rollout-gate.sh`).
    Hosts held by a blocked suspension, or suspended with a pending resource
    change, keep `signed-assertion-v1` until the hold clears or the Host
    wakes, so the list can stay non-empty for them.

- **Keep V2 off.** Leave `CONTROL_API_USER_ACCESS_ACTION_CONTEXT_V2` unset on
  control-api for the whole life of this release, including through any RPC
  Proxy rollback. A Host refuses every request that carries V2 authority, and
  an RPC Proxy older than this release refuses the V2 checkpoint that
  control-api now returns with the edge assertion.
- **Issuer.** control-api signs with `CONTROL_API_RPC_JWT_ISSUER` from
  ConfigMap `control-api-config` (namespace `control-plane`). Each Host checks
  `CLERUM_AUTH_JWT_ISSUER` from the ConfigMap HCC injects into Hosts
  (`CONTEXT_MAPPER_HOST_CONFIGMAP_NAME`, default `mcp-host-config`, namespace
  `mcp-host`); unset means `control-api`. The two values must match.
- **Completion gate.** The upgrade is complete when this lists nothing:

  ```bash
  kubectl --context "$KCTX" -n mcp-host get deployments,pods \
    -l 'clerum.io/managed-by=host-context-controller,clerum.io/host,clerum.io/rpc-proxy-edge-protocol!=signed-assertion-v1'
  ```

  and the same command with `clerum.io/rpc-proxy-edge-protocol=signed-assertion-v1`
  lists every Host. The `clerum.io/host` key leaves out the
  workspace-files-controller Deployments, which HCC also manages but which
  carry no protocol label. Hosts held by a blocked suspension, or suspended
  with a pending resource change, keep the old template until the hold clears
  or the Host wakes, so the gate can stay non-empty for them.

- **Host refusal log.** A Host logs one warning for each edge assertion it
  refuses, then answers 401. The fields are `event`
  (`runtime_edge_assertion_refused`), `reason`, `scope` (the route scope),
  `errorName` (only with `verify-failed`) and `claimError` (only with
  `claims-rejected`). No token, header value or key is logged. Example:

  ```text
  {"event":"runtime_edge_assertion_refused","reason":"verify-failed","scope":"host:approval:write","errorName":"JsonWebTokenError","timestamp":"…","level":"warn","msg":"[Server] Refused rpc-proxy edge assertion"}
  ```

  `reason` is one of `missing`, `not-a-string`, `v2-refused`,
  `no-verification-key`, `verify-failed`, `typ-mismatch` and
  `claims-rejected`. `not-a-string` does not occur over HTTP, because Node
  joins repeated headers into one string. The others mean:

  | What you see                                              | Meaning                                                                                                                                                                                          |
  | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
  | `missing`                                                 | An RPC Proxy older than this release, or a V2 request with no assertion.                                                                                                                         |
  | `v2-refused`                                              | The request carries V2 authority: the V2 policy is on. Turn it off.                                                                                                                              |
  | `no-verification-key`                                     | `CLERUM_AUTH_JWT_PUBLIC_KEY` is empty and `CLERUM_ENABLE_AUTH=false`. With auth on (the default), a Host with no key does not start.                                                             |
  | `verify-failed` with `JsonWebTokenError` on every request | The Host's key or issuer differs from control-api's signer.                                                                                                                                      |
  | `verify-failed` with `TokenExpiredError`                  | Clock skew, or a request at the end of its assertion's life.                                                                                                                                     |
  | `typ-mismatch`                                            | Signed by the right key for the edge audience, but with another header type: control-api and Host versions differ.                                                                               |
  | `claims-rejected` with `claimError`                       | The assertion's host, user, team or scope does not match this Host or route; `claimError` names which, for example `host mismatch`, `sub mismatch`, `teamId mismatch` or `route scope missing`.  |
  | `claims-rejected` with `claimError: iat is in the future` | The assertion was issued more than 5 seconds ahead of the Host's clock: the Host's clock is behind control-api's. Fix the node's time sync; the Host refuses every RPC Proxy request until then. |

- **Image tags.** Never republish a Host or RPC Proxy image tag. The HCC
  barrier checks the pod template label, not the image. A republished tag
  lets a Host pod with the old label start on the new image (wake from zero,
  eviction, node drain) while RPC Proxy is still old, and that Host answers 401.
- **Host restarts.** The upgrade replaces every Host Deployment. Host
  Deployments use the `Recreate` strategy, HCC does not wait for one Host to
  come back before it replaces the next (`HCC_HOST_FULL_RECONCILE_CONCURRENCY`,
  default 2, limits concurrent reconciles, not downtime), and the Host pod
  sets no `terminationGracePeriodSeconds`, so in-flight tasks are cut after
  the Kubernetes default of 30 seconds. Plan a maintenance window.
- **Retired edge credentials.** No release up to v0.12.1 created or read
  Secret `rpc-proxy-edge-credentials` (namespace `mcp-host`) or the key
  `RPC_PROXY_MCP_HOST_EDGE_TOKEN` in Secret `rpc-proxy-secrets` (namespace
  `rpc-proxy`); only `dev` builds from before this release did. This release
  reads neither. If your cluster ran such a `dev` build, keep both until the
  rollback window closes, then delete them: an HCC rolled back to that build
  with `CONTEXT_MAPPER_HOST_RPC_PROXY_EDGE_PROTOCOL=dedicated-header-v1` writes
  Host pods that require the Secret, and that RPC Proxy build uses the key
  only for V2 Host traffic (it starts without it).
- **Retired shared channel-reader RBAC.** This release no longer ships the
  five objects the channel-reader pods shared: ServiceAccount
  `clerum-channel-reader`, Role and RoleBinding
  `clerum-channel-reader-secrets` (namespace `channels`), and ClusterRole and
  ClusterRoleBinding `clerum-channel-reader`. An overlay apply does not delete
  them. The previous HCC writes `serviceAccountName: clerum-channel-reader`
  into every reader Deployment, so keep the five objects until the rollback
  window closes, then delete them, and only when this check passes:

  ```bash
  kubectl --context "$KCTX" -n channels get pods -l app=channel-reader \
    -o custom-columns='POD:.metadata.name,HOST:.metadata.labels.clerum\.io/host,SA:.spec.serviceAccountName'
  ```

  It passes when every listed pod's `SA` is `channel-reader-<HOST>` for its
  own `HOST`, and no pod runs as `clerum-channel-reader`. The check reads the
  pods, not the Deployment templates: a template changes before its pods do,
  and a pod of an old ReplicaSet that is still terminating stays in the list
  until it is gone, so a stalled rollout fails the check. An empty list passes
  only when no Host has channels. Then delete the five objects by name:

  ```bash
  kubectl --context "$KCTX" -n channels delete serviceaccount clerum-channel-reader
  kubectl --context "$KCTX" -n channels delete rolebinding clerum-channel-reader-secrets
  kubectl --context "$KCTX" -n channels delete role clerum-channel-reader-secrets
  kubectl --context "$KCTX" delete clusterrolebinding clerum-channel-reader
  kubectl --context "$KCTX" delete clusterrole clerum-channel-reader
  ```

  A rollback after the deletion first re-applies the five objects from the
  previous release's `deploy/base` (`deploy/base/channels/channel-reader.yaml`,
  `deploy/base/channels/rbac.yaml`, `deploy/base/cluster-wide/clusterroles.yaml`
  and `deploy/base/cluster-wide/clusterrolebindings.yaml`, for example with
  `deploy/scripts/bootstrap-rbac.sh` and `kubectl apply -f` run from a checkout
  of that release), and only then rolls the previous HCC image. From
  `channel-reader.yaml` apply only the ServiceAccount document: the file also
  holds the ConfigMap `clerum-channel-reader-config`, and its base values would
  replace the ones your overlay sets. Without the
  ServiceAccount the API server refuses the pods the previous HCC creates, and
  without the Roles a reader pod on that ServiceAccount cannot list
  CommunicationChannels or read their Secrets.

  If your reader image is private and you added `imagePullSecrets` to
  ServiceAccount `clerum-channel-reader`, they do not carry over: HCC creates
  each `channel-reader-<HOST>` ServiceAccount without `imagePullSecrets` and
  sets none on the reader Deployment. Give the nodes read access to the
  registry before this rollout. Otherwise add the `imagePullSecrets` to every
  `channel-reader-<HOST>` ServiceAccount, also for each Host created later, and
  delete the reader pods created before you did: a pod takes them from its
  ServiceAccount only when it is created. HCC keeps them, because it never
  updates a reader ServiceAccount that exists.

- **Key sync after every overlay apply.** From this release every Desktop →
  Host route depends on `CLERUM_AUTH_JWT_PUBLIC_KEY` in `mcp-host-config`;
  before it, only `POST /v1/runtime/compact` and session search did. An
  overlay apply overwrites that ConfigMap with the key literal committed in
  the overlay, so the production orchestrator (owned by
  `keyper-labs/evenfire-infra`, see above) runs
  `scripts/minikube/sync-auth-key.sh` right after it. The script patches the
  key back from `RPC_PROXY_JWT_PUBLIC_KEY` in Secret `rpc-proxy-secrets`,
  checks that every Deployment in `mcp-host` that binds the key (HCC-managed
  Hosts included) runs with it, restarts the ones that drifted, and fails
  otherwise. The orchestrator's phased apply rolls out and verifies
  control-api before RPC Proxy and HCC change. A Host started between the
  apply and the sync answers 401 on every Desktop → Host route until the sync
  restarts it.
- **Confirm three keys match before the upgrade:** the public half of
  control-api's RPC signing key (`CONTROL_API_RPC_JWT_PRIVATE_KEY` in Secret
  `control-api-secrets`, namespace `control-plane`), `RPC_PROXY_JWT_PUBLIC_KEY`
  in Secret `rpc-proxy-secrets` (namespace `rpc-proxy`), and
  `CLERUM_AUTH_JWT_PUBLIC_KEY` in ConfigMap `mcp-host-config` (namespace
  `mcp-host`). Compare SHA-256 digests of the DER public key, and print only
  the digests. Secret values are base64 in `.data`; ConfigMap values are not.
  The key may be stored with real newlines or a literal `\n` (the Host
  accepts both), so normalize it before hashing. At runtime, a Host refusal
  log with `verify-failed` and `JsonWebTokenError` is the signal that the
  keys drifted.

The in-repository executable barrier covers the supported Minikube path. Production
GCP rollout and rollback orchestration is owned by `keyper-labs/evenfire-infra`;
this OSS repository does not publish its exact workflow path. That orchestrator
must enforce both orders before this release reaches production.

[minikube.md](minikube.md) and `scripts/minikube/full-setup.sh` show the full
dependency graph. The minikube scripts are bound to a minikube profile; the
scripts under [`deploy/scripts`](../../deploy/scripts) take a `CONTEXT` and are
the ones to use elsewhere. Several of them also require `ALLOWED_CONTEXTS`, an
exact allowlist of kube-contexts they may touch.

Pick one kube-context for the whole install and pass it explicitly to every
command; do not rely on your kubeconfig's current context. The examples use
`KCTX`, and the same value goes into each script's `CONTEXT`:

```bash
KCTX='<your-context>'
```

Confirm that this is the cluster you mean:

```bash
kubectl --context "${KCTX:?set it first}" cluster-info
```

1. **CRDs.**

   ```bash
   helm --kube-context "${KCTX:?set it first}" install clerum-crds ./charts/clerum-crds
   ```

   Helm 3 does not upgrade `crds/`, so on every upgrade apply the CRD YAML
   yourself, after the release-floor check of step 4 has exited 0:

   ```bash
   kubectl --context "${KCTX:?set it first}" apply -f ./charts/clerum-crds/crds/
   ```

2. **Namespaces.** The key scripts write into existing namespaces, so create
   them first:

   ```bash
   kubectl --context "$KCTX" apply -f deploy/base/namespaces.yaml
   ```

   Your overlay apply (step 4) adds the deny-all baselines, Roles and
   cluster-wide objects. If your CD identity may not patch Roles, run
   [`deploy/scripts/bootstrap-rbac.sh`](../../deploy/scripts/bootstrap-rbac.sh)
   once with an admin kubeconfig.

3. **Keys and secrets.** Run
   [`deploy/scripts/gen-jwt-keys.sh`](../../deploy/scripts/gen-jwt-keys.sh)
   with `CONTEXT="$KCTX"`. It creates the four RSA-4096 key pairs
   (session, rpc, admin, wrc), the OAuth state HMAC and encryption key, the
   Control UI CSRF secret, the prompt-history encryption key, the session
   catalog title key (`SESSION_CATALOG_TITLE_ENCRYPTION_KEY`), and the
   Secrets and public-key ConfigMaps that carry them. Then run
   [`deploy/scripts/apply-inter-service-tokens.sh`](../../deploy/scripts/apply-inter-service-tokens.sh)
   for the service-to-service tokens with the same explicit context:

   ```bash
   CONTEXT="$KCTX" bash deploy/scripts/apply-inter-service-tokens.sh
   ```

   Know these before you run them:
   - `gen-jwt-keys.sh` generates **new** keys on every run. Running it again
     rotates every key, including the OAuth encryption key. Run it once and
     keep the output. A second run is a full re-bootstrap that cuts service,
     not a rotation: it restarts only the Deployments in `mcp-host`, so until
     you restart control-api and RPC Proxy, every Desktop → Host request
     returns 401.
   - Set `ADMIN_BOOTSTRAP_PASSWORD_HASH` (a bcrypt hash) before you run it.
     Otherwise it writes a placeholder hash.
   - It writes the `control-postgres` Secret with user `postgres` and password
     `postgres`. Replace it before Postgres first starts. A re-run resets that
     Secret to `postgres`/`postgres`, and the admin hash to the placeholder
     unless you set `ADMIN_BOOTSTRAP_PASSWORD_HASH` again.
   - `mcp-host-config` must carry the RPC public key as
     `CLERUM_AUTH_JWT_PUBLIC_KEY`. `gen-jwt-keys.sh` patches it only if the
     ConfigMap already exists, so after your first overlay apply (and after
     any apply that rewrites it) copy `RPC_PROXY_JWT_PUBLIC_KEY` from Secret
     `rpc-proxy-secrets` (namespace `rpc-proxy`) into it, then restart every
     Deployment in `mcp-host`: from this release every Desktop → Host route
     depends on that key. Never keep the key
     from the minikube copy. `control-api-public-key` and
     `clerum-wrc-public-key` are not in base: `gen-jwt-keys.sh` creates them
     and `kubectl apply -k` leaves them alone.
   - `apply-inter-service-tokens.sh` creates any missing Secret and then
     writes with `kubectl patch`, so later `kubectl apply -k` runs do not wipe
     the tokens. It keeps existing values. Minikube runs it again after every
     overlay apply; do the same. Outside minikube it
     refuses to run without `CONTROL_API_MEMBER_REGISTRATION_HMAC_SECRET` (or
     an existing value in the Secret).
   - Secrets for LLM keys and channel credentials are separate; see
     [LLM providers (operator guide)](llm-providers.md).

4. **Check the release floor, then apply your overlay**, with the ghcr
   component pinned to one release tag. This is the order of a first install.
   **For an upgrade, run step 5 between the check and the apply**: check the
   floor, apply the CRDs, run the migration script, then apply the overlay.
   control-api does not start on a database that lacks one of its migrations, and
   its Deployment stops the old pod before it starts the new one. If you apply the
   overlay first, control-api is down until the migration script has run. With an
   external database, [your own migration Job](#migrate-an-external-database) takes
   the place of the script.

   Run the check before every apply, the first install and each upgrade, from the
   checkout of the release you are about to apply. On an upgrade, run it before you
   apply the CRDs too:

   ```bash
   CONTEXT="$KCTX" ALLOWED_CONTEXTS="$KCTX" bash deploy/scripts/run-control-api-db-migration.sh \
     --check-release-floor --overlay <your-overlay>
   ```

   It renders your overlay, reads the control-api, workflow-recipes and
   gfs-controller image references from it, and applies nothing. Apply only if
   it exits 0:

   ```bash
   kubectl --context "$KCTX" apply -k <your-overlay>
   ```

   The check needs `kubectl`, `ruby` and
   [`crane`](https://github.com/google/go-containerregistry/tree/main/cmd/crane),
   with read access to your image registry. Have `crane` ready from this release
   on, also for the first install and the first upgrade: the check itself calls it
   only when a floor is recorded, or the database already has the new schema or
   cannot be read, but recording the floor after the migration (step 5) always
   reads the image labels. The check prints one reason code:

   | Code                            | Exit | Meaning                                                                                                       |
   | ------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------- |
   | `floor_not_crossed`, `eligible` | 0    | Apply.                                                                                                        |
   | `floor_missing`                 | 0    | Apply. The database has the new schema and no floor names it yet; step 5 records it when it completes.        |
   | `release_below_floor`           | 3    | This release, or the checkout you run it from, is older than the database allows. Use a newer one.            |
   | `pin_missing`                   | 3    | The floor names a service whose image your overlay does not name.                                             |
   | `pin_unreadable`                | 3    | An image label or the capability file of the checkout could not be read. The error above the code says which. |
   | `target_unreadable`             | 3    | The floor, or the database that decides without one, could not be read. The error above the code says which.  |
   | `floor_not_recorded`            | 3    | Only from step 5: the migration ran, but the new schema is incomplete, so there is nothing to record yet.     |
   | `floor_write_failed`            | 3    | Only from step 5: the migration is applied, but the floor could not be written.                               |

   A recorded floor that names the new schema decides without the database.
   Without one, a database that cannot be read does not stop a release that has the
   new schema, because that release may be what repairs it: the code is `eligible`,
   with a WARNING. Any other release is refused with `target_unreadable`: bring the
   database back first, then check again. An [external database](#database) is not read
   at all.

   **When `control-postgres` is deployed but does not start**, the check also
   refuses the apply that would repair it. That can happen on a first install,
   for example when your overlay names a StorageClass that the cluster does not
   have. Repair the database on its own first, in this order:
   1. Find out why it does not start. `kubectl describe` on the claim and the pod
      that this lists says more:

      ```bash
      kubectl --context "${KCTX:?set it first}" -n control-plane get pvc,pods -l app=control-postgres
      ```

      If nothing in your overlay is wrong, repair the cause and go on with 4.

   2. Only when the claim has to change, for example its StorageClass: Kubernetes
      does not allow that on an existing claim. This deletes a claim that is still
      `Pending`, so it never had a volume, and leaves every other one alone:

      ```bash
      if [ "$(kubectl --context "${KCTX:?set it first}" -n control-plane \
        get pvc control-postgres-data -o jsonpath='{.status.phase}')" = Pending ]; then
        kubectl --context "$KCTX" -n control-plane delete pvc control-postgres-data
      else
        echo 'Not deleted: the claim is not Pending, so it can hold your database.'
      fi
      ```

   3. Correct your overlay and apply only its claim, Deployment and Service of
      `control-postgres`. No control-api is in them, so this does not need the
      check. On an upgrade, use the checkout and the overlay of the release that is
      running, not the new one:

      ```bash
      kubectl --context "${KCTX:?set it first}" apply -k <your-overlay> -l app=control-postgres
      ```

   4. Wait until the database runs:

      ```bash
      kubectl --context "${KCTX:?set it first}" -n control-plane \
        rollout status deployment/control-postgres --timeout=180s
      ```

   5. Run the check at the top of this step again. When it exits 0, apply the whole
      overlay and go on with step 5 of the install. On an upgrade, go on with the
      CRDs.

   Only the scripts of the release with the migration
   [`0174_identity_migration_foundation`](releases-and-upgrades.md#identity-migration-schema)
   and later ones check. The scripts up to v0.14.0 do not, and nothing refuses a
   `kubectl apply -k`. To find out whether you may still deploy an older release, do
   not use the scripts of that older release. Run the check from a checkout of the
   release with this migration, or a later one, with the overlay that names the older
   images.

   **Going back to a release below a recorded floor is not supported.** The
   floor is the ConfigMap `control-api-release-floor` in `control-plane`. Do not
   delete it to get an older release through. A restored backup from before the
   floor still needs the newer release.

   **A damaged floor** refuses every release with `target_unreadable`, the right one
   too: its `requiredCapabilities` is empty or malformed. Put the recorded value
   back, for example the one you [kept next to your
   backup](control-database-backup.md#what-the-backup-does-not-cover):

   ```bash
   kubectl --context "${KCTX:?set it first}" -n control-plane patch configmap control-api-release-floor \
     --type merge -p '{"data":{"requiredCapabilities":"<recorded value>"}}'
   ```

   If you do not have it, and the ConfigMap has no `identityAuthority`, delete the
   ConfigMap. With that key the deployment has
   [unified accounts](releases-and-upgrades.md#unified-account-schema), and without
   the key control-api closes administration: open an issue for Evenfire instead.
   After the deletion the check asks the database, and step 5 records the floor again
   when the release has the new schema. With an external database,
   [record it by hand](identity-migration.md#record-the-release-floor-for-an-external-database)
   instead:

   ```bash
   kubectl --context "${KCTX:?set it first}" -n control-plane delete configmap control-api-release-floor
   ```

5. **Database migrations and roles.** On a first install this comes after the
   overlay, in an upgrade before it (see step 4). With an external database, run
   none of the scripts of this step that work on `control-postgres`:
   [migrate it yourself](#migrate-an-external-database), and set the
   [logins](#serve-with-the-restricted-logins) yourself. Otherwise run
   [`run-control-api-db-migration.sh`](../../deploy/scripts/run-control-api-db-migration.sh)
   `--overlay <your-overlay>`, then
   [`provision-control-api-runtime-roles.sh`](../../deploy/scripts/provision-control-api-runtime-roles.sh).
   The second script writes the
   [restricted logins](#serve-with-the-restricted-logins) into the Secrets of
   control-api and workflow-recipes. Until then their pods wait with
   `CreateContainerConfigError`.
   The migration script runs the same release-floor check itself, and records
   the floor after a verified migration. If the database cannot be read at that
   moment, the run fails with `target_unreadable`: bring it back, as step 4
   describes, and run the script again. If an image label cannot be read, for
   example because `crane` is missing or may not read your image registry, the run
   fails with `pin_unreadable`. The new schema is applied then, but the floor is not
   recorded: install `crane` or give it read access, and run the script again. If
   the floor cannot be written, for example because your account may not create a
   ConfigMap in `control-plane`, the run fails with `floor_write_failed`: fix that
   and run the script again. If it fails with `floor_not_recorded`, the migration
   left the new schema incomplete: read the log of the migration Job in the output,
   and do not roll out control-api before a run ends without an error. Until a run
   records the floor, the check has only the in-cluster database to tell it that a
   release is too old.
   An upgrade needs the two scripts for database logins,
   `provision-control-api-runtime-roles.sh` and, with the Global File System,
   `provision-gfs-db.sh`, only if a login is missing or a release note asks for them.
   They run after the migration and before the overlay. A login is missing if the
   Secret of a service, as in [Database](#database), has no connection string. Both
   scripts keep a login that works, so they can also run in every upgrade.
   If you use the Global File System, follow
   [GFS permission-store credential lifecycle](gfs-permission-store.md)
   (`provision-gfs-db.sh`, `provision-gfs-runtime.sh`).
   The instance-provisioning path in `provision-gfs-runtime.sh` requires `jq`.
   When it applies the overlay's instances directory, it preserves the live
   connector associations of `mcp-server/context1`; removing a connector from
   that directory does not remove the association. Remove it through Control UI
   or an explicit administrative update instead.
   `provision-gfs-runtime.sh` refuses a non-dev context unless it is listed in
   `ALLOWED_CONTEXTS` or you pass `--allow-prod`. `provision-gfs-db.sh` has no
   such guard: it runs against whatever `CONTEXT` you give it, so check that
   value before you run it.

6. **First admin.** control-api creates the bootstrap admin from
   `CONTROL_API_ADMIN_BOOTSTRAP_USERNAME`, `CONTROL_API_ADMIN_BOOTSTRAP_EMAIL`
   and `CONTROL_API_ADMIN_BOOTSTRAP_PASSWORD_HASH` when it initializes the
   schema, and only while no other active admin exists. The control-api image
   runs with `NODE_ENV=production`, so it will not start without the hash.
   It does start with the placeholder hash `gen-jwt-keys.sh` writes when
   `ADMIN_BOOTSTRAP_PASSWORD_HASH` is unset; that placeholder is not a usable
   password.
   The minikube seed scripts are test tooling; do not use them here.
   With unified accounts there is no bootstrap admin: see
   [First setup with unified accounts](#first-setup-with-unified-accounts) before you
   run step 5.

7. **UIs and the Desktop App.** `control-ui` and `profile-ui` are in base. The
   Desktop App is distributed to users, not deployed; see
   [Ship it to your users](../surfaces/desktop-app.md#ship-it-to-your-users).

8. **First Host, Context and channel.** Start with the smallest declarative
   config. See the [CRD reference](../crds/README.md).

9. **Connectors.** Add McpServers on an allowlisted Context; see
   [Add an MCP server](../how-to/add-mcp-server.md).

10. **Member invitations.** Decide how invitation email is sent before you
    invite anyone; see [member invitations on self-hosted](../how-to/member-invitations-self-hosted.md).
    The zero-config path is `CONTROL_API_MEMBER_REGISTRATION_MODE=hosted`:
    control-api enrolls itself with evenfire's registration hub, which sends
    the mail. It requires your Profile UI and Control UI base URLs to be
    **real, publicly resolvable domains** (the host guard refuses `localhost`,
    IP literals and dotless hostnames) plus egress to
    `registration.evenfire.ai`. The alternative is to run your own
    `member-registration-service` (not in this repository) and keep the
    default mode, `remote`. Minikube's `127.0.0.1` URLs cannot use hosted mode.

11. **Observability.** [`monitoring/`](../../monitoring/README.md) is an
    optional Loki and Grafana starter (Helm values and a dashboard). It is
    not part of `deploy/base`.

For the generation-aware Desktop GFS rollout, read the [operator parity
compatibility contract](../architecture/gfs-desktop-operator-parity.md#rollout-and-compatibility-contract)
before upgrading. The first rollout intentionally requires one sign-in per
existing external session, and direct callers of `DELETE /api/v1/members/:userId`
must send both a non-empty `reason` and an `Idempotency-Key`.

## First setup with unified accounts

With [unified accounts](releases-and-upgrades.md#unified-account-schema) there is no
bootstrap administrator. The first administrator is a member account that you create
yourself, once, before anything outside the cluster can reach Control UI or Control
API: until then whoever comes first becomes the administrator.

The images of control-api, gfs-controller and workflow-recipes need the capability
`identity-canonical`. Without it the script of step 2 refuses with
`release_below_floor` and applies nothing. These steps are for the in-cluster
`control-postgres`.

1. Follow the [install order](#install-order) up to the overlay, and leave out of the
   overlay everything that makes Control UI or Control API reachable from outside,
   such as the Ingress.

2. In step 5 there, choose an id for this deployment, from letters, digits, dots,
   dashes and underscores. Keep it. If you give the option again, it has to be the same
   id. An upgrade does not need the option.

   ```bash
   CONTEXT="${KCTX:?}" ALLOWED_CONTEXTS="${KCTX:?}" \
     bash deploy/scripts/run-control-api-db-migration.sh --overlay '<your-overlay>' \
     --fresh-install '<deployment id>'
   ```

   It refuses with `ingress_open` while it sees a way in from outside. It does not see
   every way, such as a proxy of your own. Then set the logins, as step 5 says.

3. In another terminal, with `KCTX` set there too, open a way to control-api and leave
   it open:

   ```bash
   kubectl --context "${KCTX:?}" -n control-plane port-forward --address 127.0.0.1 \
     service/control-api 18090:8090
   ```

   Go on only after it prints `Forwarding from 127.0.0.1:18090`. If it ends with an
   error instead, another program may have this port, and would get the password. Then take
   another number, there and in the next step.

4. Ask whether the setup is open:

   ```bash
   PORT=18090
   curl -sS --noproxy '*' "http://127.0.0.1:$PORT/api/v1/admin/auth/capabilities"
   ```

   It has to say `"identityMode":"canonical"` and `"setup":"pending"`. If it says
   `unavailable`, wait two minutes and ask again: a pod sees a new release floor only
   after a while.

   Control UI has a page for steps 5 and 6. To use it instead, open a way to
   `service/control-ui` (port 3000) as in step 3, and open it in a browser. It asks for the
   address, the name and the password.

5. Enter the address and the name of the administrator:

   ```bash
   ADDRESS='<address>'
   NAME='<name>'
   ```

   Then the password, 8 to 256 characters. It is not shown, and it does not get into
   the history of the shell. Paste this block alone:

   ```bash
   printf 'Password: '; IFS= read -rs PASSWORD; echo
   ```

6. Create the administrator:

   ```bash
   printf '%s' "${PASSWORD:?}" |
     jq -Rs --arg email "${ADDRESS:?}" --arg name "${NAME:?}" \
       '{email: $email, name: $name, password: .}' |
     curl -sS --noproxy '*' -w '\n%{http_code}\n' -H 'content-type: application/json' --data-binary @- \
       "http://127.0.0.1:${PORT:?}/api/v1/admin/auth/setup"
   unset PASSWORD
   ```

   | Answer                                         | Meaning                                                                                                                                                                      |
   | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | 200                                            | Done. This works once                                                                                                                                                        |
   | 400                                            | The error names what is wrong with the address, the name or the password                                                                                                     |
   | 409 `setup_unavailable`                        | The setup is done already. If it was not you, **do not open the installation**: somebody else is its administrator                                                           |
   | 409 `setup_account_not_verified`               | The address belongs to a member, and this is not their password, or they cannot sign in with one. The log of control-api has the reason (`first_setup_refused`)              |
   | 429                                            | Another password is being checked, or there were too many wrong ones. Wait as long as `retryAfterSeconds` says. If it does not stop after a few minutes, see below the table |
   | 503 `account_rules_not_in_force`               | The migrations are not complete. The log names what is missing                                                                                                               |
   | 503 `setup_state_conflict`                     | The setup is pending, and there is an active administrator. The log has their number. See below the table                                                                    |
   | 503 `authority_unverifiable`                   | The database and the release floor do not belong together                                                                                                                    |
   | 503 `Initial admin setup is incomplete; retry` | It failed, and the log has the cause (`first_setup_failed`). Ask as in step 4 whether the setup is still open, and if so, repeat steps 5 and 6                               |

   If no answer comes, or a 503, ask as in step 4: `"setup":"done"` means that it worked.

   **If the 429 does not stop after a few minutes**, the check of passwords is stuck, and
   waiting does not help. The one exception is the address of a member after five wrong
   passwords: that is a lock, and it ends after 15 minutes. For everything else, follow
   [Recover password verification ownership](../how-to/password-work-ownership-recovery.md).
   It needs the login of the owner of the database, and no administrator. Then repeat
   steps 5 and 6.

   **`setup_state_conflict` does not come about by itself:** somebody has changed the
   database by hand. Stop, and look at the database before you go on.

7. End the command of step 3. Now apply the overlay with the Ingress, and sign in to
   Control UI with the address and the password.

8. Write the receipt of the setup into the release floor. A database without this receipt,
   such as a backup from before the setup, is refused from then on:

   ```bash
   deploy/scripts/run-control-api-owner-command.sh --context "${KCTX:?}" --command status
   ```

   It has to end with `The release floor says the same now.` It can run as often as you
   like, and says `The release floor says the same.` from the second time on.

Take a [backup](control-database-backup.md) now. **A backup from before the first setup
opens the setup again when it is restored**, and whoever comes first becomes the
administrator. Before you restore one, remove everything that makes Control UI or Control
API reachable from outside, as in step 1. The [restore](control-database-backup.md#restore-for-real)
says how the release floor forgets the receipt again.

## When no administrator can sign in

With [unified accounts](releases-and-upgrades.md#unified-account-schema) whoever runs
the installation can make a member an administrator again, and give them a new password
in the same step. It needs access to the cluster, but no administrator, no provider and
no email. It creates no account: the address has to belong to an active member. Without
unified accounts it changes nothing, and says `the release floor names no deployment`.

**Is this the reason?** `--command status` says whether the database and the release floor
agree. If they do not, no administrator can sign in, and this command does not help:

```bash
deploy/scripts/run-control-api-owner-command.sh --context "${KCTX:?}" --command status
```

Then enter the address of the member, and why you do this. The reason goes into the audit
log, so it must not contain a secret:

```bash
ADDRESS='<address>'
REASON='<reason, 1 to 500 characters>'
```

Run the command from the root of the checkout, in a terminal. It asks for the new password
twice, 8 to 256 characters, and does not show it. If the member knows their password, leave
out `--reset-password`. Paste this block alone:

```bash
deploy/scripts/run-control-api-owner-command.sh --context "${KCTX:?}" --command recover \
  --email "${ADDRESS:?}" --reason "${REASON:?}" --reset-password
```

With an [external database](#migrate-an-external-database), create the Secret
`control-api-postgres-owner` as in step 1 there, and add `--external-database` to both
commands. Afterwards delete the Secret and your file: they hold the password of the owner.

The script starts a pod with the image and the settings of the control-api that is
deployed, runs `node dist/recoverAdministrator.js` in it with the login of the owner of the
database, and deletes the pod at every end. It takes the id of the deployment from the
release floor, **not from the database**, because the comparison of the two is what
protects you. Its last lines say what is true and what to do next.

**If it does not say what happened,** for example because the connection to the cluster
broke, run the same command again. It is right in both cases, and brings the member to the
state that you want.

| Reason                                  | What to do                                                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `deployment_mismatch`                   | **Stop: this is the database of another installation.** Do not try another id. Find out which database it is       |
| `user_not_found`                        | No member has this address. Check how it is written                                                                |
| `user_retired`                          | The member was removed. Take another one                                                                           |
| `setup_pending`                         | There was no first administrator yet: do the [first setup](#first-setup-with-unified-accounts)                     |
| `the release floor names no deployment` | This installation has no unified accounts, or a switch was interrupted. `--command status` says which              |
| `legacy_accounts`                       | The database has no unified accounts, although the release floor names a deployment. `--command status` says more  |
| `authority_unverifiable`                | The record of the accounts in the database is missing or damaged. Restore the [backup](control-database-backup.md) |
| `account_rules_not_in_force`            | The migrations are not complete. Run them again                                                                    |

**The command cannot see that the database was restored.** The id is the one of the
installation, so a restored backup of the same installation passes the comparison. What
was changed after that backup is missing in it, also who was made or removed as an
administrator. After a restore, do
[these steps](control-database-daily-backup.md#after-a-restore) first. While the script
knows of a restore that is not finished, it refuses.

A change ends every earlier administrator session of this member, and an open
administrator invitation to their address. With a new password they are signed out of Profile UI and the Desktop App too, the links to reset a
password that they have not used end, and they can sign in at once.
Without one, a member who is locked after wrong passwords still gets a 429 at the
sign-in until the lock ends, after 15 minutes at the latest.

If the sign-in still fails, with the answer 429 for everybody who has a password, the
check of passwords itself is stuck. The recovery works then too, but does not repair
that: see
[Recover password verification ownership](../how-to/password-work-ownership-recovery.md).

## Ask who is an administrator

`node dist/administratorStatus.js` says whether people are administrators now. Run it in
the control-api that is serving. It only reads, with the login of that pod, and needs no
password. It needs [unified accounts](unified-accounts.md).

It takes no arguments. The question is one line of JSON on its standard input, because a
cluster can record the arguments of `kubectl exec`, and an address must not be there. To
ask about an address, enter it first. Paste this block alone:

```bash
printf 'Address: '; IFS= read -r ADDRESS
```

Then ask:

```bash
printf '%s\n' "${ADDRESS:?}" | jq -Rc '{emails: [.]}' |
  kubectl --context "${KCTX:?}" -n control-plane exec -i deployment/control-api \
    -c control-api -- node dist/administratorStatus.js
```

An address is found as an administrator invitation finds it. Capitals and outer spaces
do not matter for an address in printable ASCII. One with other letters is found when it
is given as the account stores it. Where the account stores another spelling, the answer
says `ambiguous`.

The question can have four lists, with 0 to 20 entries altogether. `{}` asks
about the installation only:

```json
{
  "users": ["<id of a member>"],
  "emails": ["<address>"],
  "invitations": ["<id of an invitation>"],
  "requests": [{ "by": "<id of the administrator>", "key": "<idempotency key>" }]
}
```

The answer is one line of JSON with `outcome`, and each list in the order of the
question. The log goes to stderr and can name ids, never an address:

```json
{
  "outcome": "answered",
  "deploymentId": "<id>",
  "setup": "done",
  "receiptId": "<id>",
  "users": [],
  "emails": [{ "userId": "<id>", "exists": true, "active": true, "isAdministrator": true }],
  "invitations": [],
  "requests": []
}
```

`setup` is `pending` until the first setup has made the first administrator, and `done`
after it. `receiptId` is the id of the receipt in the record of the accounts, or `null`.
After the first setup it belongs into the release floor, so that a database that does not
have this receipt is refused:
[step 8 of the first setup](#first-setup-with-unified-accounts) writes it there.

| Field             | Meaning                                                                                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userId`          | The member, or `null` if there is none                                                                                                                      |
| `exists`          | There is such a member, also a removed one                                                                                                                  |
| `active`          | The member was not removed                                                                                                                                  |
| `isAdministrator` | They are an administrator now. Always `false` for a removed member                                                                                          |
| `ambiguous`       | Only for an address: it fits two accounts, or one that is stored in another spelling. `active` and `isAdministrator` are `null`: not known. Ask with the id |
| `state`           | Only for an invitation of an administrator, see below                                                                                                       |

An invitation is `pending`, `expired`, `accepted`, `revoked` or `unknown`. The other
fields are about the member who accepted it, as they are now. Until somebody accepts it,
`userId` is `null` and the rest is `false`. An expired invitation shows as `revoked`
after a new one to the same address has replaced it. `unknown` is an id that no
invitation of a member account has.

A promotion or an invitation is sent with an `Idempotency-Key` header, and its answer
can get lost. `requests` says whether it arrived, without sending it again: each entry
has `by`, the id of the administrator who sent it, and `key`, the key; a key outside
printable ASCII cannot be asked about. An entry of the
answer has one of these as `outcome`:

| `outcome`   | Meaning and other fields                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| `none`      | No invitation and no promotion or demotion was committed with this key for this administrator                             |
| `invited`   | An invitation. `invitationId`, and `state`, `userId`, `exists`, `active` and `isAdministrator` as for `invitations`       |
| `promoted`  | A promotion. `userId`, `exists`, `active` and `isAdministrator` of the person, as they are now                            |
| `demoted`   | A demotion, with the same fields                                                                                          |
| `ambiguous` | The key was used for an invitation and also for a promotion or a demotion. Look at who administers and at the invitations |

`none` is final only when the request cannot be under way any more: one that is not
committed yet shows as `none`.

| Exit code | Meaning                                          |
| --------- | ------------------------------------------------ |
| 0         | `answered`                                       |
| 1         | No answer. The log names the cause. Ask again    |
| 2         | The command or the question was not as expected  |
| 3         | `refused`: no answer. `code` says why, see below |

| `code`                      | Meaning                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------- |
| `unified_accounts_required` | This installation has no unified accounts                                                         |
| `authority_unverifiable`    | The release floor and the database do not agree on who administers, or one of them cannot be read |

## Upgrades

[Back up Postgres and verify the backup](control-database-backup.md), run the
release-floor check of [install step 4](#install-order) from the new checkout,
apply the CRDs from it, run the migration script of step 5, then roll out every
image from the same release tag.
The check comes before the CRDs, because a refused release must not leave its
older CRDs under the newer pods that keep running. The full order and the feature-specific
runbooks are in [releases and upgrades](releases-and-upgrades.md#upgrade-notes):

- [Workflow output PVC upgrade](workflow-output-pvc-upgrade.md)
- [Plugin Workload SDK upgrade and policy migration](plugin-workload-sdk-upgrade.md)
- [GFS permission-store credential lifecycle](gfs-permission-store.md)

## Security non-negotiables

- Do not run with `CLERUM_DEV_MODE=true`, and never expose `mcp-host`'s runtime
  port beyond the NetworkPolicy-allowed edge services. The edge trust headers
  it accepts are forgeable by anyone who can reach the port.
- Keep default-deny NetworkPolicies; only open (context, server) pairs you intend.
- Switch both connector-image allowlists to enforce
  (`CONTEXT_MAPPER_ENFORCE_IMAGE_ALLOWLIST=true` for HCC and
  `CONTROL_API_ENFORCE_IMAGE_ALLOWLIST=true` for control-api), and narrow both
  allowed-prefix lists.
- Custom workflow coordinator images are off by default
  (`WRC_ENABLE_CUSTOM_COORDINATOR_IMAGE=false`). If you turn them on, keep
  `WRC_REQUIRE_COORDINATOR_IMAGE_DIGEST=true` (the default), which requires a
  sha256 digest.
- Let control-api and workflow-recipes serve with their restricted Postgres
  logins only: set
  [`CONTROL_API_REQUIRE_RESTRICTED_DB_ROLE=true`](#serve-with-the-restricted-logins)
  on both.
- Replace every development default: the `postgres:postgres` database
  credentials, the minikube `rpc-proxy-config` secrets, and any placeholder
  key or hash.
- Treat approval policy as a control, not a UX preference.
- Report vulnerabilities per [SECURITY.md](../../SECURITY.md).

## What this repository does not provide

- **A production overlay.** Only minikube overlays exist. The base
  kustomization mentions GKE overlays; those are not in this repository.
- **An ingress controller, Ingress objects or certificates.** The optional
  Cloudflare Tunnel stack in `deploy/base/ingress` is the only edge
  component, and it is not included by default.
- **External secret-manager integration.** There is no Vault or External
  Secrets Operator wiring. Secrets are plain Kubernetes Secrets created by the
  scripts above.
- **Self-hosted model endpoints.** Each LLM provider has a fixed API endpoint
  (Azure OpenAI takes `AZURE_OPENAI_ENDPOINT`), and agent egress excludes
  private address ranges. A model server on your private network is not
  reachable as shipped.
- **Highly available Postgres or scheduled backups.** Base runs one Postgres
  replica. Backups are [taken on demand](control-database-backup.md); you
  schedule, encrypt and store them.
- **The member-registration service.** Use hosted mode or run your own.
- **Turnkey cloud-vendor guides.**

## License

evenfire is open source under **MPL-2.0**: self-hosting, modification, and
commercial use are permitted; file-level copyleft applies when you distribute
modified MPL-licensed files. See [LICENSE](../../LICENSE).

## Related

- [Releases and upgrades](releases-and-upgrades.md)
- [Configuration reference](../reference/configuration.md)
- [Minikube setup](minikube.md)
- [WorkflowRecipes operations](workflow-recipes-guide.md)
- [Host PVC layout upgrade from v0.10.x / v0.11.x](host-pvc-layout-upgrade.md)
- [Member invitations on self-hosted](../how-to/member-invitations-self-hosted.md)
- [Architecture / topology](../architecture/platform-topology.md)
- [FAQ](../faq.md)
