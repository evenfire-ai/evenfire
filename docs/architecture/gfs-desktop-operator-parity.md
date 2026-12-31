# Self-hosted Desktop GFS operator parity

This page documents the self-hosted boundary that gives the initial Desktop
identity GFS operator parity with its linked Control Admin. The relationship is
created only by supported initial setup, is scoped to GFS, and is resolved from
authoritative lifecycle state on every authorization decision.

With [unified accounts](../deploy/unified-accounts.md) the administrator is a member
account, and there is no Control Admin. The boundary and the lifecycle below hold for
it too, with the differences under
[Member accounts as parent](#member-accounts-as-parent).

![Self-hosted Desktop GFS operator parity](diagrams/gfs-desktop-operator-parity-overview.svg)

- [Executive flow PNG](diagrams/gfs-desktop-operator-parity-overview.png)
- [Executive flow editable source](diagrams/gfs-desktop-operator-parity-overview.json)
- [Detailed architecture SVG](diagrams/gfs-desktop-operator-parity.svg)
- [Detailed architecture PNG](diagrams/gfs-desktop-operator-parity.png)
- [Detailed architecture editable source](diagrams/gfs-desktop-operator-parity.json)

## Security boundary

Operator authority exists only when all of the following are true:

1. The external session is authenticated.
2. The Desktop user is active and its authentication generation matches the
   token.
3. The linked Control Admin is active and its session generation matches. For a
   member account as parent, see
   [Member accounts as parent](#member-accounts-as-parent).
4. The current immutable link generation is active and matches both exact IDs.

Any missing, stale, retired, malformed, or conflicting state fails closed. A
bare user UUID never implies operator authority. Revoking the link removes only
the operator elevation; the Desktop user may continue using ordinary GFS
permissions while active.

## Lifecycle

- Initial setup creates the Desktop identity, default membership, Control Admin,
  and generation 1 link atomically.
- Control UI revoke records the actor, reason, request ID, idempotency outcome,
  and a retained revoked tombstone.
- Reactivation inserts a new successor generation after an explicit row-version
  check. A revoked generation is never mutated back to active.
- Parent retirement revokes the active generation before marking the parent
  retired. Restrictive foreign keys prevent hard deletion from erasing link
  history.
- Session and authority generations are checked at the data-plane boundary, so
  previously issued tokens cannot continue to authorize a retired user or a
  revoked/stale operator generation.

## Member accounts as parent

A deployment whose administrators are member accounts stores links with such an
account as their parent. The authority record of the deployment decides which
links give access to files: links to a Control Admin while those administer, and
links to a member account once those do. A link of the other kind gives nothing,
and the Desktop user has ordinary GFS permissions. The same holds while the
record cannot be verified. A link that was adopted from a Control Admin counts
for its member only.

- The first setup makes one account, a new one or that of a member, both the
  Desktop user and the administrator, and links it to itself in the same
  transaction while `CONTROL_API_DESKTOP_GFS_OPERATOR_LINKING_ENABLED` is on.
- The demotion of the administrator revokes the link, and so does the removal of the
  administrator or of the Desktop user.
- The member account must be active, administer, and have the
  `admin_authority_generation` that the token names. There is no fallback to the
  Control Admins.
- Control API compares the administrator, the Desktop user and the link before
  it signs a token, in the transaction of every write to its own database, and
  every 30 seconds while it passes a file on. GFSC compares them again on every
  request, together with the record.
- When the link ends during a request, the answer is
  `503 gfs_authority_unavailable`, because the session of the Desktop user is
  still good. A link to an account that does not administer any more answers
  `403 gfs_operator_link_invalid` until it is revoked.
- `gfs_audit` names the member account as `canonical_admin:<uuid>`: in `subject`
  for its own requests to GFSC, otherwise in `actor_on_behalf_of`.

The session of the administrator who acts decides what an id means. In the
session of a member account, `:adminId` in
`/admin/control-admins/:adminId/gfs-operator-link` is the id of a member. The
id of a Control Admin answers `404`, also when a member has the same UUID and
does not administer and has no link.

- A new link stores member ids only. A link that was adopted from a Control
  Admin keeps its parent, creator and lineage.
- One active link is allowed per administrator and per Desktop user.
- A link that names only a Control Admin belongs to the history of the member
  that this Control Admin became. In the read, its `parentKind` is
  `control_admin`. When it is revoked, it can get a successor in the same
  lineage, which names the member only; the old link is not changed. While it is
  active, it can only be revoked. The history of a Control Admin who became
  nobody, or somebody else, is not shown and cannot be reactivated.
- The read returns `parentGeneration`, `predecessorId`, `lineageGeneration` and
  `rowVersion`. A reactivation has to send all four back together with a
  `reason`. If one of them has changed, for example because the parent lost the
  administration and got it back, the answer is `409 link_conflict` and nothing
  is written. `parentGeneration` is a string of decimal digits.
- Revoking is always possible, also after the parent has lost the
  administration. A revocation can name the `generation` and the `rowVersion`
  that were read. If another generation is active by now, the answer is
  `409 link_conflict`: a successor starts with row version 1 again, so the
  version alone does not tell them apart. If no link is active any more, the
  answer is `200` with `revoked: false`.

### Open streams when the administrator changes

Two kinds of stream report file activity to an administrator: the watch of the
linked Desktop user (`GET /external/gfs/watch`) and the feed of Control UI
(`GET /gfs/entity-changes/stream`). Both keep the `admin_authority_generation`
they were opened with. A demotion, a password reset, another address and a
retirement change it, so the stream ends, also when the same person administers
again a moment later. "Sign out everywhere" does not change it: it ends the
person's own Desktop sessions with their watch, and neither the feed nor the
watch of another Desktop user who is linked to them. Of somebody who is linked to
themselves it ends the elevated watch too, because that is part of a session that
they sign out of.

**The watch ends within 30 seconds** of the commit, on every replica. The number
comes from these values:

| Step                                                                                         | Time          | From                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The signal arrives.                                                                          | at the commit | PostgreSQL `NOTIFY` from the trigger on `users`. The replica holds the streams at once, from memory and without a statement: nothing that it still holds back, queued or being read, goes out any more. What it wrote to the response before counts as sent, see the last row. |
| The held streams close.                                                                      | 0.25 s        | One window collects the signals.                                                                                                                                                                                                                                               |
| The same window has to read the members of a changed team, and the database does not answer. | up to 8.75 s  | 0.25 s, two attempts of 4 s (2 s for a connection, 2 s for the answer), 0.5 s between them. The streams stay held.                                                                                                                                                             |
| The signal cannot be read, or the window has more than 10 000 of them.                       | up to 5 s     | Every stream is held and closed.                                                                                                                                                                                                                                               |
| No signal, because the connection that listens broke.                                        | at once       | PostgreSQL or the network closed it. All streams close, and none opens until it is back.                                                                                                                                                                                       |
| No signal, and nobody noticed that the connection broke.                                     | up to 25 s    | It sends itself an echo every 10 s. A check every 5 s closes all streams when the last one is older than 20 s. File changes use the same connection, so a stream reports none in this time.                                                                                    |
| The link is compared with the database, whatever the signals say.                            | up to 20 s    | At every heartbeat of the stream, `GFS_WATCH_HEARTBEAT_MS` (5 to 25 s).                                                                                                                                                                                                        |
| The client takes what was written to the response before the hold.                           | up to 5 s     | From the close on. Then the connection is cut, and what the client has not taken is dropped.                                                                                                                                                                                   |

The longest path is 25 s without a signal and 5 s for a client that does not
read. Every replica listens for itself, so more replicas do not add up. External
REST passes the bytes on and ends its answer with the one from Control API. What
it or the network has already taken cannot be called back.

**The feed** checks the cookie it was opened with before everything that it
writes, heartbeats included, so nothing goes out after the commit that the check
has seen. The change of an administrator is itself a reason to report, and ends
the feed at the next poll (`ENTITY_CHANGE_STREAM_POLL_MS`, 1 s). If there is
nothing to write, the cookie is checked 15 s after the last time, so the feed ends
**within 16 seconds** (20 with the longest poll). A client that is slow to take
what is written does not move this: a poll waits 10 s for it at most, and is over
before the next check is due.

A client that takes nothing has 5 s more for the end of its feed. Then the
connection is cut, **21 seconds** after the commit at the latest (25 with the
longest poll), and what Control API still has for it is dropped. The connection
counts against the limits of the feed until it is closed.

While the changes cannot be read or the check has no answer, the feed says nothing,
and does not end either. After one check without an answer it can take up to 18 seconds from
the commit until the feed ends (30 with the longest poll).

The maximum lifetime of a stream and the expiry of a token are no part of this:
they end a stream some time, and prove nothing about its administrator.

## Request and rate-limit boundaries

External REST applies the GFS edge backstop in this order:

`token-IP 600/min → authenticated client-IP 1200/min → aggregate 1800/min`

Control API then applies distributed, authority-aware limits:

- token mint: 10/min per Desktop user;
- per-class budgets, each applied per session, per (class, trusted client IP)
  and per resolved actor:

  | Class         | Routes                                                                 | Default | Env var                                             |
  | ------------- | ---------------------------------------------------------------------- | ------- | --------------------------------------------------- |
  | `resource`    | resolve, capabilities, upload status, resources, affordances, children | 480/min | `CONTROL_API_EXTERNAL_GFS_RESOURCE_READ_RL_PER_MIN` |
  | `proxy-read`  | `GET proxy/:rid`                                                       | 480/min | `CONTROL_API_EXTERNAL_GFS_PROXY_READ_RL_PER_MIN`    |
  | `grants-read` | `GET grants`                                                           | 120/min | `CONTROL_API_EXTERNAL_GFS_GRANTS_READ_RL_PER_MIN`   |
  | `shares-read` | `GET shares`                                                           | 120/min | `CONTROL_API_EXTERNAL_GFS_SHARES_READ_RL_PER_MIN`   |
  | mutations     | every write, grant and share mutation                                  | 90/min  | `CONTROL_API_EXTERNAL_GFS_OPERATION_RL_PER_MIN`     |

- all classes together: 1200/min per trusted client IP. The four read
  defaults sum to the same 1200.

Each value is overridable up to a compiled ceiling. Control API refuses to
boot when the mutation budget exceeds the resource, grants or shares read
budget, or when any read budget exceeds the per-IP bucket. The proxy has no
mutation counterpart and is checked only against the per-IP bucket.

These Postgres buckets count calendar minutes. Behind them, each route has a
per-replica in-memory backstop whose 60 s window starts at the first request
of a key. The two windows are not aligned, so one actor can get up to about
`2L − 1` requests of one class through in any sliding 60 s, per Control API
replica (959 at the 480 resource default), not `L`.

When the rate-limit Postgres backend cannot answer, the external GFS routes
fail closed: `503 { "error": "gfs_rate_limit_unavailable" }` with
`Retry-After: 2`. The limiter uses its own pool (`RATE_LIMIT_POOL_MAX`,
default 6), so a saturated core pool does not take it down. The limit is not
skipped.

GFSC applies a second, per-replica limit to agent (host principal) calls:
`GFS_AGENT_READ_RL_PER_MIN_PER_REPLICA` (default 300) and
`GFS_AGENT_WRITE_RL_PER_MIN_PER_REPLICA` (default 120). Host Context
Controller writes both into every gfsc pod from
`CONTEXT_MAPPER_GFSC_AGENT_READ_RL_PER_MIN_PER_REPLICA` and
`CONTEXT_MAPPER_GFSC_AGENT_WRITE_RL_PER_MIN_PER_REPLICA`. Changing either
value, or the gfsc image, changes the gfsc pod template and restarts the gfsc
fleet once.

The buckets remain separate. A request rejected by a narrower boundary cannot
consume a broader bucket. IPv6 canonical-key normalization and cross-layer 429
header coherence are tracked as independent global follow-ups:

- [Issue #352](https://github.com/evenfire-ai/evenfire/issues/352)
- [Issue #353](https://github.com/evenfire-ai/evenfire/issues/353)

The non-GFS external directory, team, member, invitation, workflow, decision,
notification, and OAuth route families also retain two independent edge gates:
the source-IP backstop defaults to 1,200/min and the per-session fairness
bucket defaults to 120/min; authenticated operation buckets default to 60/min
where the route defines them. These are independent scopes, not one global
numeric hierarchy: an operator may override any value without making the
Control API fail to boot, and the service preserves the exact positive integer
provided. At startup, a crossed recommendation (`operation > session` or
`session >= client-IP`) emits an advisory diagnostic because one bucket may
dominate or become redundant; it never silently clamps the operator's value.
The IP gate is intentionally first, so rotating or malformed session tokens
cannot evade the source-IP ceiling, while a shared NAT is not limited to the
narrower per-session budget. These gates do not change the GFS read/mutation
budgets above.

## Migration sequence

| Migration                                    | Responsibility                                                                      |
| -------------------------------------------- | ----------------------------------------------------------------------------------- |
| `0091_gfs_desktop_operator_links`            | Explicit `initial_setup` Desktop/Admin relationship.                                |
| `0092_gfs_audit_actor_correlation`           | Desktop actor, effective admin, source, and request correlation.                    |
| `0093_gfs_desktop_operator_link_generations` | Immutable generations, lineage, tombstones, CAS, and restrictive parent FKs.        |
| `0094_desktop_user_retirement_lifecycle`     | Active/retired Desktop lifecycle, typed retirement actors, and idempotent outcomes. |
| `0095_gfs_lifecycle_authority_projection`    | GFSC lifecycle projection, readiness checks, and least-privilege reads.             |
| `0096_control_admin_session_version_default` | Safe session-generation defaults for existing Control Admin rows.                   |

The deployment pre-gate applies migrations in order, reconciles the runtime
roles and ACL manifest, verifies readiness, and only then exposes consumers.
Rollback disables new issuance and mutations; it does not down-migrate or
delete retained lifecycle evidence.

## Rollout and compatibility contract

The first deployment of generation-aware authority deliberately invalidates
older external session tokens that do not carry `authGeneration`. Operators
must expect an ordinary sign-in again after the rollout; this is a bounded
security migration, not a legacy-token grace path. Deploy the Control API
token producer only after the GFSC lifecycle projection and readiness gate are
green, so a mixed fleet cannot issue claims an older data-plane verifier would
silently ignore.

The external member-retirement endpoint now requires a non-empty `reason` and
an `Idempotency-Key`. First-party Profile UI callers send both values. Clients
using the external API directly must adopt this contract before upgrading; the
server does not synthesize an idempotency key because doing so would make a
retry non-deterministic and could duplicate a retirement side effect.

This is a version-one contract change: a direct caller that omits either field
receives `400` and must be upgraded before the new Control API is rolled out.
The first generation-aware deployment likewise invalidates pre-existing session
tokens without `authGeneration`; users must sign in once after the rollout.

## Validation surface

- Unit and integration suites cover setup, authority resolution, lifecycle
  transitions, token generations, audit attribution, route guards, rate-limit
  bucket separation, migration/readiness contracts, and Desktop/Control UI
  states.
- The browser certificate covers setup-linked operator access, operator root
  CRUD, ordinary-user behavior, grant/share lifecycle, visible Control UI
  revoke, reactivation/revoke generations, and audit correlation.
- The supported branch-owned Minikube profile is reused with local images; the
  pre-gate binds the deployed marker to the exact worktree HEAD and cluster
  fingerprint.
