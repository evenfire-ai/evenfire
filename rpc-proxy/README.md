# RPC Proxy

External-facing user-scoped JSON-RPC proxy for MCP servers and MCP hosts.

## Security Model

- Clients authenticate with `external-rest-api` first.
- Clients request RPC access tokens via `external-rest-api` (`POST /api/v1/rpc/token`).
- `control-api` issues/signs the RPC JWTs via internal endpoints.
- `rpc-proxy` validates issuer, audience, signature, scopes, and expiry.
- A token for one resource (`POST /api/v1/rpc/resource-token`) opens the routes of its Host or recipe, and with a Host the MCP account routes. It carries no scopes: `control-api` checks its session and the access on every request that carries it. An open recipe app sends its cookie instead.
- An open recipe app uses the cookie that `POST /api/v1/sandbox-ui/:recipeNs/:recipeName/session` sets. The access is checked there, and the session too with a token for the recipe. After that, the routes `view/*` check only the cookie: its signature, its expiry and its recipe. They do not check the session or the access again, whichever token the cookie was obtained with. After a logout or a lost access:
  - New requests to the app pass until the cookie expires: 300 s by default (`RPC_PROXY_SANDBOX_UI_COOKIE_MAX_AGE_SEC`). After a logout, an RPC access token that has not expired can still get a new cookie, because it names no session.
  - A response that is already open, such as an SSE stream or a long answer, has no time limit in `rpc-proxy`. It can go on after the cookie expires.
  - `oauth/token` and `oauth/grant`, which also use the cookie, do check the access on every call. They check the session when the cookie names one: a cookie obtained with a token for the recipe does, one obtained with an RPC access token does not.
- A sleeping Host is woken by `POST /api/v1/rpc/hosts/:hostRef/wake`, and by the requests that can wait for it (messages, approvals, sessions, models, task result and cancel, artifacts). Those need `?wake=true` with a token for one resource, or the scope `host:wake:write` with an RPC access token; without it they answer `502` when the Host sleeps. While a request waits, losing the access ends it, and it reaches the Host only if `control-api` confirmed the access in the last 5 s. With a token for one resource, the same goes for its session; an RPC access token names no session, so only the access is checked.
- Access is enforced by:
  - user-to-context mapping from `control-api` (`userId -> contextIds`)
  - allowed MCP servers returned by `control-api` for each user
  - allowed MCP hosts returned by `control-api` for each user
  - scope checks (`mcp:servers:list`, `mcp:server:invoke`, `host:message:invoke`, `host:status:read`, `host:health:read`, `host:activity:read`)
  - upstream server URLs provided by `control-api`

## Control API Discovery

`rpc-proxy` resolves access and MCP connectivity through `control-api`:

- uses JWT `sub` as `userId`
- calls `control-api` for `contextIds` and allowed MCP servers (including URLs)
- caches user access/server lookups in-memory for a short TTL
- treats `teamId` in the token as informational; authorization is user/context based

## Endpoints

- `GET /health`
- `GET /api/v1/rpc/servers` (requires `mcp:servers:list`)
- `POST /api/v1/rpc/:serverName` (requires `mcp:server:invoke`)
- `POST /api/v1/rpc/hosts/:hostRef/messages` (requires `host:message:invoke`)
- `GET /api/v1/rpc/hosts/:hostRef/activity` (requires `host:activity:read`)
- `GET /api/v1/rpc/hosts/:hostRef/activity/stream` (requires `host:activity:read`)
- `GET /api/v1/rpc/hosts/:hostRef/status` (requires `host:status:read`)
- `GET /api/v1/rpc/hosts/:hostRef/status/stream` (requires `host:status:read`)
- `GET /api/v1/rpc/hosts/:hostRef/health` (requires `host:health:read`)

## Host Runtime Contract

Host runtime routes in `rpc-proxy` are REST-oriented and scope-specific. The status stream is a read-only telemetry channel.

| Endpoint                                     | Method | Required Scope        | Access Type | Transport |
| -------------------------------------------- | ------ | --------------------- | ----------- | --------- |
| `/api/v1/rpc/hosts/:hostRef/messages`        | `POST` | `host:message:invoke` | Write       | REST      |
| `/api/v1/rpc/hosts/:hostRef/activity`        | `GET`  | `host:activity:read`  | Read        | REST      |
| `/api/v1/rpc/hosts/:hostRef/activity/stream` | `GET`  | `host:activity:read`  | Read-only   | SSE       |
| `/api/v1/rpc/hosts/:hostRef/status`          | `GET`  | `host:status:read`    | Read        | REST      |
| `/api/v1/rpc/hosts/:hostRef/health`          | `GET`  | `host:health:read`    | Read        | REST      |
| `/api/v1/rpc/hosts/:hostRef/status/stream`   | `GET`  | `host:status:read`    | Read-only   | SSE       |

Notes:

- `status/stream` does not accept request bodies and must not be used for message submission.
- `activity/stream` is read-only telemetry and never accepts message submission payloads.
- `activity` and `activity/stream` never include chain-of-thought/internal reasoning text.
- Message submission is only via `POST /api/v1/rpc/hosts/:hostRef/messages`.

### Streams

A stream lives no longer than its token, whichever of the two it is.

| Stream                                                                           | Needs left of the token to open       | Ends                                                   |
| -------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------ |
| `status/stream`                                                                  | `RPC_PROXY_UPSTREAM_TIMEOUT_MS` + 5 s | `RPC_PROXY_UPSTREAM_TIMEOUT_MS` + 2 s before the token |
| `activity/stream` and `/api/v1/rpc/hosts/:hostRef/tasks/:taskId/progress/stream` | 10 s                                  | with the token                                         |

- With less left, the answer is `401` with `code: token_expiring` and no stream: ask for another token. If tokens live less than that margin plus 5 s, another would not help: the stream opens for what is left, and a warning is logged.
- At its end the stream sends `auth-expired`, then `closed`. Open it again with a new token. The activity and progress streams do not repeat the steps that happened in between. 5 s after its token expires, a client that `rpc-proxy` has not been able to send everything to is disconnected, also one that reads but slowly.
- After a logout or a lost access, an open stream goes on until then: 120 s at most with the default lifetime of a token for one resource, 300 s with an RPC access token.

`POST /api/v1/rpc/:serverName` expects a JSON-RPC 2.0 request body:

```json
{
  "jsonrpc": "2.0",
  "id": "1",
  "method": "tools/list",
  "params": {}
}
```

`POST /api/v1/rpc/hosts/:hostRef/messages` expects a REST request body:

```json
{
  "content": "hello from desktop",
  "channelType": "rpc",
  "sender": "desktop-app"
}
```

## Host Message Authorization Flow

```mermaid
sequenceDiagram
  participant Desktop as desktop-app
  participant Proxy as rpc-proxy
  participant Gateway as control-api-rpc-gateway
  participant Control as control-api
  participant Host as mcp-host/<hostRef>

  Desktop->>Proxy: POST /api/v1/rpc/hosts/:hostRef/messages (Bearer RPC JWT)
  Proxy->>Proxy: Verify RS256 JWT + iss/aud + typ=user + exp + scope + hostRefs
  Proxy->>Gateway: GET /api/v1/rpc/access/users/:userId/mcp-hosts/:hostRef
  Gateway->>Control: Forward allowlisted path
  Control->>Control: Validate internal caller + x-rpc-access-token + claim binding
  Control-->>Proxy: { userId, hostRef, url, edgeAssertion } or 403
  Proxy->>Host: POST /v1/runtime/messages (x-clerum-edge-assertion: edgeAssertion)
  Host-->>Proxy: runtime response
  Proxy-->>Desktop: REST response body
```

Required JWT claims for host message path:

- `typ=user`
- `sub=<userId>`
- `teamId=<teamId>`
- `scopes` includes `host:message:invoke`
- `hostRefs` includes target `:hostRef` (wildcard `*` is rejected)
- `iss`, `aud`, `iat`, `exp`, `jti` valid

## Troubleshooting

- `401 Unauthorized`: token malformed/expired/wrong issuer-audience/signature. `code` is `invalid_token`, or `session_not_live` when the session of the token has ended; both ask for another token. So does `token_expiring`, of a stream whose token is about to end (see [Streams](#streams)). A `401` of the Host itself, or for a delegation v2 that was refused, has no `code`.
- `403 resource_mismatch`: the token is for one resource (`typ: resource_access`) and the route is about another, or admits no such token. `control-api` is not called.
- `503 authority_unavailable`: `control-api` could not decide. That includes a `401` that is not about the user, such as a refused `RPC_PROXY_CONTROL_API_SERVICE_TOKEN`; the OAuth routes answer it as `502`. On a wake it is also a `403` of the Kubernetes API, which does not let `control-api` write to the Host: it arrives without the denial reason header (`x-host-access-denial-reason`), so it says nothing about the access of the user.
- `403 Forbidden: missing scope`: token does not include the required route scope.
- `403 Forbidden: user cannot access this host`: host not in token `hostRefs` and/or denied by `control-api` RPC-access policy.
- `504 Gateway Timeout`: upstream MCP target unreachable (check network policy and service reachability).

## Environment

See `.env.example`.

Critical variables:

- `RPC_PROXY_JWT_PUBLIC_KEY`
- `RPC_PROXY_JWT_ISSUER`
- `RPC_PROXY_JWT_AUDIENCE`
- `RPC_PROXY_CONTROL_API_BASE_URL`
- `RPC_PROXY_CONTROL_API_CACHE_TTL_MS`

Required in production:

- `RPC_PROXY_CONTROL_API_SERVICE_TOKEN`

`RPC_PROXY_JWT_PUBLIC_KEY` must match the public key for `CONTROL_API_RPC_JWT_PRIVATE_KEY`.

## Local Run

Use Node 24 or newer. Start `control-api` first with `CLERUM_DEV_MODE=true`
so it creates the shared development signing keys, then start this service in
a separate terminal:

```bash
cd rpc-proxy
npm install
CLERUM_DEV_MODE=true npm run dev
```

`make dev` also opts into this local mode. It is rejected with
`NODE_ENV=production`. Without this opt-in, set `RPC_PROXY_JWT_PUBLIC_KEY`
explicitly.

The shared store defaults to `control-api/.dev-keys` in the same checkout.
Leave `EVENFIRE_DEV_KEY_STORE` unset or blank to use that default; a nonblank
override must be an absolute path set consistently in all three services.
`control-api` persists generated keys across restarts, and this service reads
`rpc.public.pem` at startup.

If `CONTROL_API_RPC_JWT_PRIVATE_KEY` is supplied through the environment, set
`RPC_PROXY_JWT_PUBLIC_KEY` to its matching public key explicitly. The signer
does not update the store for an environment-supplied key, so an older store
may contain a different identity. After deleting or rotating stored keys, or
switching to an environment-supplied key, reconfigure the verifier as needed
and restart it. Running verifiers do not silently refresh their key identity.

JWT material is checked by the shared `@clerum/jwt-key-policy`. Configure an
RSA public key as SPKI or PKCS#1 PEM. An X509 certificate may carry the public
identity, without CA, hostname or expiry validation. Private PEM environment
values remain accepted for legacy compatibility and are converted to public
SPKI; prefer supplying only the public half. Store public files reject private
material. Exactly one complete PEM object is required; bundles, encrypted
private material, non-RSA keys and historical committed identities fail.

Every RS256 key must be RSA-2048 or stronger, including verifiers. This
deliberately rejects previously accepted weak verifier keys under
[RFC 7518 section 3.3](https://www.rfc-editor.org/rfc/rfc7518.html#section-3.3).
The material/read limit is 64 KiB. Invalid explicit input never selects a
different source or regenerates an identity.

The dev store requires POSIX no-follow/nonblocking/exclusive-file guarantees,
trusted ancestor directories and cooperating services with the same effective
UID. It does not defend against hostile ancestors or same-UID processes.
Use explicit signing/verifying environment keys for different users or
unsupported platforms; this verifier then performs no store access. Corrupt
or rejected keys require operator repair; they are not rotated automatically.

`make docker-build` uses the repository root context. The equivalent command
from that root is `docker build -f rpc-proxy/Dockerfile .`. The image preserves
the service/package layout and excludes package tests and local key data.

## Kubernetes Deploy (Hardened Defaults)

The `deploy/` manifests include:

- non-root container + `RuntimeDefault` seccomp
- dropped Linux capabilities
- read-only root filesystem with writable `/tmp`
- resource requests/limits and health probes
- ingress TLS and basic rate limiting annotations
- restrictive `NetworkPolicy` and `PodDisruptionBudget`

Before deploying, create a real secret from `deploy/example.secret.yaml` values:

```bash
kubectl create secret generic rpc-proxy-secrets -n rpc-proxy \
  --from-literal=RPC_PROXY_JWT_PUBLIC_KEY='-----BEGIN PUBLIC KEY-----\nreplace-with-rs256-public-key\n-----END PUBLIC KEY-----' \
  --from-literal=RPC_PROXY_CONTROL_API_SERVICE_TOKEN='replace-with-rpc-proxy-token'
```

Then deploy:

```bash
cd rpc-proxy
make deploy
```

Update `deploy/ingress.yaml` host/TLS secret and `deploy/networkpolicy.yaml` selectors/ports for your cluster.
