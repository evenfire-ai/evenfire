# Webhook Proxy

Cluster-shared webhook ingress: a stateless, registry-validated router that
accepts public webhook traffic and forwards it to the right per-recipe
webhook-gateway. It holds no secrets beyond one control-api service token,
does no HMAC verification (that is the gateway's job), and buffers no bodies —
requests are streamed through.

## How it works

1. A request arrives at `ANY /api/v1/webhook/:recipeNs/:recipeName/:webhookId`
   (TLS is terminated upstream at the cluster edge; the proxy listens on plain
   HTTP).
2. The proxy validates the three path segments locally, then counts the
   request against its client address and its webhook (see
   [Security](#security)), before doing anything else.
3. It looks the webhook up in control-api's internal registry
   (`GET /internal/webhook/registry/:ns/:name/:id`), authenticating with
   `Authorization: Bearer <service token>` plus `x-service-token:
webhook-proxy`, with a 5s lookup timeout. Results are cached in memory for
   `WEBHOOK_PROXY_REGISTRY_CACHE_TTL_MS` (default 5s) — hits **and** misses,
   so probe bursts against unknown ids don't hammer control-api. Transient
   `upstream_error` results are never cached.
4. On a registry hit it enforces the webhook's method allow-list (405
   otherwise) and a `Content-Length` pre-check against
   `min(registry maxBodyBytes, WEBHOOK_PROXY_MAX_BODY_BYTES_CEILING)` (413),
   then streams the request to the gateway service/namespace/port returned by
   the registry, dropping the `DROP_HEADERS` set from `src/forwarder.ts`
   (`cookie`, `host`, `connection`, `keep-alive`, `proxy-connection`,
   `transfer-encoding`) and rewriting `Host`.

Three extra routes bypass the registry entirely and are forwarded to
workflow-approval-request-reader for provider approval/chat callbacks:
`/webhooks/telegram`, `/webhooks/slack/:id` and `/webhooks/teams/:id`.

## Configuration

All configuration is via environment variables (`src/config.ts`):

| Variable                                          | Default                                                                   | Purpose                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `WEBHOOK_PROXY_HTTP_PORT`                         | `8095`                                                                    | Public-facing HTTP port                                                                                                  |
| `WEBHOOK_PROXY_METRICS_PORT`                      | `9090`                                                                    | Health port (`/healthz`, `/readyz`)                                                                                      |
| `WEBHOOK_PROXY_CONTROL_API_BASE_URL`              | `http://control-api.control-plane.svc.cluster.local:8090/api/v1`          | Registry lookup endpoint                                                                                                 |
| `WEBHOOK_PROXY_WORKFLOW_APPROVAL_READER_BASE_URL` | `http://workflow-approval-request-reader.channels.svc.cluster.local:8098` | Upstream for `/webhooks/telegram`, `/webhooks/slack/:id` and `/webhooks/teams/:id`                                       |
| `WEBHOOK_PROXY_CONTROL_API_SERVICE_TOKEN`         | `dev-webhook-proxy-token`                                                 | Service token registered in control-api (rotate in production)                                                           |
| `WEBHOOK_PROXY_SANDBOX_NAMESPACE`                 | `sandbox-recipes`                                                         | Namespace pin — `:recipeNs` must equal this                                                                              |
| `WEBHOOK_PROXY_REGISTRY_CACHE_TTL_MS`             | `5000`                                                                    | TTL for cached registry results (positive and negative)                                                                  |
| `WEBHOOK_PROXY_UPSTREAM_TIMEOUT_MS`               | `30000`                                                                   | Timeout for the gateway/reader forward                                                                                   |
| `WEBHOOK_PROXY_MAX_BODY_BYTES_CEILING`            | `10485760`                                                                | Declared `Content-Length` pre-check (chunked bodies without `Content-Length` pass through to the gateway's streamed cap) |
| `WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE`             | `3000`                                                                    | Requests per minute from one client address, per pod, all targets together; more get a 429                               |
| `WEBHOOK_PROXY_TARGET_RATE_LIMIT_PER_MINUTE`      | `600`                                                                     | Requests per minute from one client address to one provider route or recipe webhook, per pod; more get a 429             |
| `WEBHOOK_PROXY_READER_MAX_CONCURRENT_PER_ADDRESS` | `40`                                                                      | Requests to the reader in progress at once from one client address, per pod; more get a 429                              |

## Ports

- `8095` — public webhook traffic (HTTP; TLS terminated at the edge). Also
  answers `/healthz` and `/readyz`.
- `9090` — separate health server (`/healthz`, `/readyz`); used by the
  readiness/liveness probes in the deploy manifests.

## Security

Defense-in-depth. The request limits, the namespace pin, the segment
revalidation and the raw path matching all act before any registry lookup; the
first bullet says where the limits sit among the other checks.

- **Request limits per client address** — provider routes are counted before
  the concurrency limit below, so a request that limit refuses is counted too.
  Recipe webhooks are counted after the namespace pin and the segment
  revalidation and before the registry lookup, so every answer after that point
  is counted too: the lookup's 404 and 400, and the CORS, method and body-size
  refusals. Only the requests answered before the limit is checked (unknown
  routes, the namespace pin and segment answers, `/healthz`, `/readyz`) are not
  counted. The counts use a fixed
  one-minute window, kept in memory per pod (`src/rateLimit.ts`), at two
  levels: `WEBHOOK_PROXY_TARGET_RATE_LIMIT_PER_MINUTE` for one target (the
  path as sent: one provider route such as `/webhooks/slack/:id`, or one recipe
  webhook; a provider route id spelled with different `%` escapes counts as
  different targets) and
  `WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE` for all targets of the address
  together. Only accepted requests are counted, so a target at its limit does
  not use up the total of the others. All targets of one address still share
  the total: a provider that delivers many targets from one address can reach
  it, and the total is the value to raise. Over either limit the answer is 429
  `rate_limited` with `Retry-After`, before the body is forwarded or the
  registry is asked. The address is the last `X-Forwarded-For` entry, which the
  Cloudflare tunnel delivers, or the socket address without that header. IPv6
  addresses of one `/56` network count as one client address. The first refusal
  logs `rate_limited: path=<reader|recipe> limit=<address|target>`: once per
  address and window for the total, once per address, target and window for a
  target.
- **Concurrent reader requests per client address** — the reader needs the whole
  body before it can authenticate the sender, so one address may have at most
  `WEBHOOK_PROXY_READER_MAX_CONCURRENT_PER_ADDRESS` requests to the provider
  routes in progress per pod. The next one gets 429 `rate_limited` with
  `Retry-After: 1` and logs `concurrency_limited: path=reader` once until that
  address has none left in progress. Recipe webhooks are not counted. The reader
  answers a Slack message or click only after it hands it to `channel-reader`,
  which can take up to 2.5 seconds, and the request counts until then. When many
  Slack channels deliver from one address, size the limit for that wait: Slack
  sends a refused event again, but not a refused click.
- **Microsoft Teams** — a Teams app with the permission to receive all messages
  sends far more requests to these limits; see
  [Microsoft Teams volume](#microsoft-teams-volume).
- **Namespace pin** — `:recipeNs` must equal `WEBHOOK_PROXY_SANDBOX_NAMESPACE`
  or the request gets a generic 404 `webhook_not_found`.
- **Segment revalidation** — `:webhookId` is checked against `WEBHOOK_ID_RE`
  (`src/config.ts`), the same pattern the gateway and CRD use, and the gateway
  revalidates it independently; `:recipeName` is checked against
  `RECIPE_NAME_RE`, a proxy-side check only (the gateway never sees the recipe
  name).
- **No URL-decoding** — path segments are matched in raw form, so encoded
  traversal attempts like `%2e%2e` never decode into `..`.
- **No existence leak via CORS** — per-webhook CORS posture (allowed origins
  from the registry) is resolved only _after_ the webhook is confirmed to
  exist; pre-registry failures carry no `Access-Control-Allow-Origin` echo.
  `OPTIONS` preflights are answered locally (never forwarded), and the
  `Access-Control-Allow-Headers` echo is clamped to 256 chars.
- **Minimal trust surface** — zero runtime npm dependencies
  (`dependencies: {}` in `package.json`), no body buffering, and a fixed
  drop-list on forward (`cookie`, `host`, `connection`, `keep-alive`,
  `proxy-connection`, `transfer-encoding`). The proxy injects no identity
  headers; `X-Clerum-*` handling belongs to the gateway.
- **Container hardening** — runs as non-root uid 1001 (Dockerfile and deploy
  manifest), read-only root filesystem, all capabilities dropped,
  `RuntimeDefault` seccomp.
- **NetworkPolicies** — `deploy/base/webhook-ingress/networkpolicies.yaml`
  applies deny-all plus narrow allows: ingress from the cloudflared tunnel on
  8095 and monitoring on 9090; egress only to control-api, labelled
  webhook-gateway pods in the sandbox namespace,
  workflow-approval-request-reader, and DNS (port 53 to kube-system).

## Microsoft Teams volume

Without extra permissions, Teams sends a bot only 1:1 messages, messages that
mention it, and button presses. Once a team or a group chat accepts
`ChannelMessage.Read.Group` or `ChatMessage.Read.Chat` (see
[Connect Teams](../docs/how-to/connect-teams.md#let-the-bot-receive-messages-that-do-not-mention-it)),
Teams sends every message that people write there. Each one is a request to
`/webhooks/teams/:id`, and the proxy counts it before the reader decides that
the message does not address the bot. The limits are per client address and per
pod, and many teams can arrive from one Microsoft address:

| Setting                                           | Deployed value | What it limits for Teams                                                         |
| ------------------------------------------------- | -------------- | -------------------------------------------------------------------------------- |
| `WEBHOOK_PROXY_TARGET_RATE_LIMIT_PER_MINUTE`      | `600`          | Messages and presses per minute for one Teams bot (one `:id`)                    |
| `WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE`             | `3000`         | Requests per minute for all targets that the address delivers to, added up       |
| `WEBHOOK_PROXY_READER_MAX_CONCURRENT_PER_ADDRESS` | `40`           | Requests that wait for the reader at the same time, all provider routes together |

The deployed values are in the `webhook-proxy-config` ConfigMap of
`deploy/base/webhook-ingress/webhook-proxy.yaml`. Pods read them at start, so
restart the Deployment after a change.

A request over a limit gets 429 whatever it carries, so a busy team can also
make a mention or an approval button fail. Microsoft does not document whether
Teams sends a refused message again: treat it as lost.

Raise a limit when Teams traffic makes its log line appear:

- `rate_limited: path=reader limit=target`: raise
  `WEBHOOK_PROXY_TARGET_RATE_LIMIT_PER_MINUTE`. Raise it before you add the
  permissions if the teams and chats of one bot together write more than 600
  messages in a minute.
- `rate_limited: path=reader limit=address`: raise
  `WEBHOOK_PROXY_RATE_LIMIT_PER_MINUTE`. Keep it above the limit of one target,
  so that one bot cannot use up the total of the others.
- `concurrency_limited: path=reader`: raise
  `WEBHOOK_PROXY_READER_MAX_CONCURRENT_PER_ADDRESS`. For a channel message that
  mentions the bot, and for most other replies in a thread, the reader asks
  control-api about the thread before it answers, and the request counts until
  then. Check first
  that the reader and control-api answer at their usual speed: a slow
  control-api fills this limit without more traffic.

## Testing

The vitest suites cover registry caching semantics, route validation,
method/body-size enforcement, the CORS matrix (`test/registry.test.ts`,
`test/server.e2e.test.ts`), the request limits (`test/rateLimit.test.ts`) and
the configuration checks (`test/config.test.ts`):

```bash
cd webhook-proxy
npm install
npm test
```

## Deploy

Kubernetes manifests live in
[`deploy/base/webhook-ingress/`](../deploy/base/webhook-ingress/)
(Deployment, Service, ConfigMap, Secret, NetworkPolicies — namespace
`webhook-ingress`, 2 replicas). Replace the placeholder
`WEBHOOK_PROXY_CONTROL_API_SERVICE_TOKEN` secret value before production use;
it must match the `webhook-proxy` entry in control-api's internal
service-token config.
