# External REST API

`external-rest-api` (deployed as image `external-rest-api`) stores and serves user profile channel identifiers (email, slack username, telegram id), team membership roles, invitation workflows, and RPC token brokerage.

## Stack

- Node.js + TypeScript
- Express.js
- Internal REST integration with `control-api` (through the profile control funnel)
- Internal REST integration with `member-registration-service` for outbound email delivery

## Key Endpoints

- `GET /api/v1/me` - current user + team + profile
- `GET /api/v1/me/contexts` - contexts authorized for the authenticated user
- `GET /api/v1/me/agents` - agents authorized for the authenticated user
- `GET /api/v1/me/access/catalog` - every agent, context, connector, app and workflow the user
  reaches, directly or through any of their teams (`sections?`, a comma-separated list of `hosts`,
  `contexts`, `connectors`, `apps` and `workflows`)
- `GET /api/v1/me/sessions` - the user's desktop session catalog (`agent?`, `limit?`, `cursor?`)
- `POST /api/v1/me/sessions/hidden` - hide a batch of sessions (`{items: [{agent, chatId}]}`, up to 500;
  a user keeps at most 10 000 hidden sessions, and items past that are rejected as `hidden_limit`)
- `PUT /api/v1/me/profile` - update current user profile channels
- `POST /api/v1/team` - create a team, with the caller as its `admin`; returns the team, not a session
- `GET /api/v1/teams/:teamId` - the team and the caller's role in it
- `PUT /api/v1/teams/:teamId/name` - rename the team (`admin`)
- `POST /api/v1/teams/:teamId/members/invite` - invite a member (`admin/inviter`)
- `PATCH /api/v1/teams/:teamId/members/:userId/role` - change a member's role (`admin`)
- `DELETE /api/v1/teams/:teamId/members/:userId` - remove a member (`admin`)
- `GET /api/v1/teams/:teamId/directory/search?q=...` - search the members of the team
- `GET /api/v1/team/contexts` - contexts authorized for the team of the session
- `GET /api/v1/team/agents` - agents authorized for the team of the session
- `POST /api/v1/rpc/token` - issue short-lived RPC access token for `rpc-proxy`
- `POST /api/v1/rpc/resource-token` - issue a token for one Host or one workflow recipe (V2 sessions only)
- `GET /api/v1/team/members` - list the members of the team of the session
- `POST /api/v1/team/members/invite` - invite a member to it (`admin/inviter`)
- `DELETE /api/v1/team/members/:userId` - remove a member from it (`admin`)
- `DELETE /api/v1/members/:userId` - retire a member account (`admin`); requires
  JSON `{ "reason": "<non-empty>" }` and an `Idempotency-Key` header. Missing
  fields return `400`; this is a breaking v1 contract for direct clients.
- `POST /api/v1/invitations/accept` - accept invitation after profile-ui sign-in
- `GET /api/v1/directory/search?q=...` - search the members of the team of the session

The routes under `/api/v1/team/` and `/api/v1/directory/search` act on the team of the session. A V2
session has none, so use `/api/v1/teams/:teamId` instead. The lists of members, contexts and agents
have no equivalent there.

A request of a session may send `X-Evenfire-Expected-User` with the id of the user it is for. If the
session is of another user, the answer is a 409 with the code `session_account_changed` and nothing
is done. Profile UI sends it with every change: the tabs of a browser share one session cookie, and
one of them may still show the account that was signed in before. Without the header nothing is
compared. `GET /api/v1/me` and the routes that sign in, renew, sign out or are proved by a link do
not look at it.

## Roles

- `admin`: invite and delete members
- `inviter`: invite members
- `member`: basic profile usage

## Environment

See `.env.example`.

Environment variables:

- `EXTERNAL_REST_API_PORT`: HTTP port the service listens on (default `8091`).
- `EXTERNAL_REST_API_CORS_ORIGIN`: Allowed CORS origin for browser requests (`*` allows all origins).
- `EXTERNAL_REST_API_CONTROL_API_BASE_URL`: Base URL for internal calls to `control-api` (typically through the profile control funnel).
- `EXTERNAL_REST_API_CONTROL_API_SERVICE_TOKEN`: Shared bearer token used when `external-rest-api` authenticates to `control-api`.
- `EXTERNAL_REST_API_CONTROL_API_SERVICE_NAME`: Service identity sent in `x-service-token` for `control-api` internal auth checks (default `external-rest-api`).
- `EXTERNAL_REST_API_MEMBER_REGISTRATION_SERVICE_BASE_URL`: Base URL for internal calls to `member-registration-service`.
- `EXTERNAL_REST_API_MEMBER_REGISTRATION_SERVICE_SERVICE_TOKEN`: Shared bearer token used when `external-rest-api` authenticates to `member-registration-service`.
- `EXTERNAL_REST_API_MEMBER_REGISTRATION_SERVICE_SERVICE_NAME`: Service identity sent in `x-service-token` for `member-registration-service` internal auth checks.
- `EXTERNAL_REST_API_PROFILE_SESSION_COOKIE_TTL_SECONDS`: Profile session cookie retention in seconds (default `2592000`, 30 days). Use a practical positive safe integer, for example `604800` for seven days; an unset or blank value uses the default and an invalid value fails startup. The current parser has no upper-bound check, and extremely large values can fail when Express serializes the cookie expiry. This setting does not extend the signed token's expiry.
- `EXTERNAL_REST_API_JWT_PUBLIC_KEY`: RSA public key used to verify session JWTs locally in `external-rest-api` (RS256).
- `EXTERNAL_REST_API_JWT_ISSUER`: Expected `iss` claim for session JWT verification.
- `EXTERNAL_REST_API_JWT_AUDIENCE`: Expected `aud` claim for session JWT verification.

Session JWT issuance is centralized in `control-api`. `external-rest-api` verifies session JWTs locally with a public key and still uses `control-api` for internal profile/team operations.

## Security Model

`external-rest-api` uses a delegated security model where identity and session authority remain in `control-api`, while `external-rest-api` enforces request-level guards for public endpoints.

- **Session issuance authority**: `external-rest-api` forwards password and OIDC sign-in to `control-api` internal auth endpoints, and `control-api` checks the identity and mints Clerum session tokens.
- **Local session verification**: protected routes in `external-rest-api` validate bearer tokens locally using `EXTERNAL_REST_API_JWT_PUBLIC_KEY` (RS256) with issuer and audience checks.
- **Internal service authentication**: calls from `external-rest-api` to `control-api` include `Authorization: Bearer <service-token>` plus `x-service-token: <service-name>`, and are checked by `control-api` internal middleware.
- **Delegated email delivery**: invitation email dispatch is forwarded to `member-registration-service`, which owns the actual SMTP integration.
- **Authorization boundary**: team membership and role decisions are enforced by `control-api` profile services; `external-rest-api` acts as the external facade and transport boundary.
- **Reduced machine-to-machine surface**: service-token access to `/directory/search` was removed; directory lookups now require an authenticated user token.

### Forwarding Endpoints Security

The new access discovery endpoints are forwarding-only endpoints that preserve claim-binding security:

- `GET /api/v1/me/contexts` forwards to `control-api` `GET /api/v1/external/users/:userId/contexts`.
- `GET /api/v1/me/agents` forwards to `control-api` `GET /api/v1/external/users/:userId/agents`.
- `GET /api/v1/me/sessions` and `POST /api/v1/me/sessions/hidden` forward to `control-api`
  `/api/v1/external/users/:userId/sessions[...]`; only `agent`, `limit` and `cursor` (empty
  values included) are forwarded from the query, and only `items` from the body. control-api's
  answer is relayed unchanged (including the `hidden_limit` rejections of the batch once the
  user's hidden sessions reach the cap), except a 429: either of control-api's limiters (the
  per-session edge one, with a text body, and the per-user one on hides, with a JSON body)
  reaches the client as `429 {error: "rate_limited", retryAfterSeconds}` with `Retry-After` and
  the quota headers control-api sent, reporting nothing left. Sessions are hidden only with
  `POST /api/v1/me/sessions/hidden`, which carries each chatId in the body, so any valid chatId
  (`.` and `..` included) can be hidden.
- `GET /api/v1/me/access/catalog` forwards to `control-api` `GET /api/v1/external/access/catalog`.
  `external-rest-api` refuses an invalid `sections` itself, with `400 invalid_sections`, and answers
  with `Cache-Control: no-store`. Each section has its own `status`; only `ok` means that
  everything it depends on could be read. `connectors` lists the servers of the contexts that the user's agents use, so
  it can be `ok` and empty for a user who holds a context without an agent and may still connect an
  account of its servers.
  How a client reads the answer:
  - Section `status`: with `partial` the list is valid but something could not be read; `error` and
    `not_requested` have no list. With any of the three, keep what you last had for whatever
    is not listed. With `ok`, what is not listed cannot be used now, but the user may still have access
    to it: an agent that an administrator disabled is not listed either, and comes back when it is
    enabled. Do not delete local data only because an item is missing.
  - `errors[].code`: `source_unavailable` (a read failed), `timeout` (it took too long) or
    `grant_status_unavailable` (the connected accounts could not be read; only in `connectors`). If the
    access of the user itself cannot be read, there is no catalog: the answer is
    `503 {error: "authority_unavailable"}`.
  - `teams` names only the teams that appear in some `access` of the answer, not every team of the user.
  - Connector `status` `unknown`: its account could not be read. `canConnect: null`: whether the user may
    connect it could not be decided. Both mean "not known", never "no": do not show them as not
    connected or not allowed. `canConnect: true` means that the user is allowed and the server is declared
    correctly; connecting can still fail, for example with `integration_not_configured` when its client
    Secret is missing.
  - `invocable`: the server is enabled and can be called. It says nothing about the account.
- `/api/v1/teams/:teamId/...` forwards to `control-api` `/api/v1/external/teams/:teamId/...`, and its
  directory search to `/api/v1/external/directory/search?teamId=`. `control-api`'s 4xx and 503 keep
  their status; any other failure of it is a `502`.
- `GET /api/v1/team/contexts` forwards to `control-api` `GET /api/v1/external/teams/:teamId/contexts`.
- `GET /api/v1/team/agents` forwards to `control-api` `GET /api/v1/external/teams/:teamId/agents`.

Security guarantees:

- Caller must present a valid bearer session token (`requireAuth`).
- `external-rest-api` derives `userId` from verified token claims, never from user input.
- The team of `/api/v1/teams/:teamId/...` comes only from the path, and must be a canonical lowercase
  UUID: anything else is a `400` that never reaches `control-api`. The team and role of the token are
  not read; `control-api` checks the caller's current membership and role in that team. A team that
  does not exist gets the same `403` as one the caller is not in.
- The older `/api/v1/team/...` routes and `/api/v1/directory/search` take the team from the token claims.
- `external-rest-api` forwards the same session token to `control-api` in `x-user-session-token`.
- `control-api` re-validates the token at route level, that `:userId` is its user, and that this user is a current member of `:teamId`, preventing cross-user or cross-team data access.

## Security Improvements (Next Steps)

- **Harden Google claim validation**: explicitly require `email_verified=true` and document accepted identity claims.
- **Keep centralized policy for sensitive operations**: use a hybrid model where critical actions still perform live authorization checks in `control-api`.
- **Strengthen transport and network boundaries**: enforce TLS everywhere, tighten NetworkPolicies, and limit egress from `external-rest-api` to only required services.
- **Improve credential hygiene**: move all service credentials to Kubernetes Secrets, rotate regularly, and avoid inline placeholders in deployment examples.
- **Add security-focused tests**: extend tests for tampered tokens, disabled users, role downgrades, and authorization regression cases across route handlers.
- **Add audit logging**: emit structured auth and privileged-action audit events with request correlation IDs across `external-rest-api` and `control-api`.

## Local Run

Use Node 24 or newer. Start `control-api` first with `CLERUM_DEV_MODE=true`
so it creates the shared development signing keys, then start this service in
a separate terminal:

```bash
cd external-rest-api
npm install
CLERUM_DEV_MODE=true npm run dev
```

`make dev` also opts into this local mode. It is rejected with
`NODE_ENV=production`. Without this opt-in, set
`EXTERNAL_REST_API_JWT_PUBLIC_KEY` explicitly.

The shared store defaults to `control-api/.dev-keys` in the same checkout.
Leave `EVENFIRE_DEV_KEY_STORE` unset or blank to use that default; a nonblank
override must be an absolute path set consistently in all three services.
`control-api` persists generated keys across restarts, and this service reads
`session.public.pem` at startup.

If `CONTROL_API_SESSION_JWT_PRIVATE_KEY` is supplied through the environment,
set `EXTERNAL_REST_API_JWT_PUBLIC_KEY` to its matching public key explicitly.
The signer does not update the store for an environment-supplied key, so an
older store may contain a different identity. After deleting or rotating stored
keys, or switching to an environment-supplied key, reconfigure the verifier as
needed and restart it. Running verifiers do not silently refresh their key
identity.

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
from that root is `docker build -f external-rest-api/Dockerfile .`. The image
preserves the service/package layout and excludes package tests and local key
data.

## Kubernetes Deploy

```bash
cd external-rest-api
kubectl apply -f deploy/example.secret.yaml
make deploy
```

`deploy/deployment.yaml` expects `EXTERNAL_REST_API_JWT_PUBLIC_KEY` in the `external-rest-api-secrets` Secret.
