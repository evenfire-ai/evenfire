# Workflow Approval Request Reader

The inbound half of channel-based workflow approvals. Approval prompts are
delivered to Slack/Telegram by other platform components; this service receives
the provider callbacks that come back — approval button clicks, enrollment
messages, and Slack chat messages — normalizes them, and submits decisions to
the right workflow-runtime mcp-host.

## How it works

Endpoints (plain `node:http`, no framework):

- `GET /health`
- `POST /webhooks/telegram` — Telegram bot webhook updates
- `POST /webhooks/slack/:targetId` — Slack events / interactivity, per target
- `POST /webhooks/teams/:targetId` — Microsoft Teams activities, per target

In the cluster, provider traffic reaches these routes through `webhook-proxy`
(`/webhooks/telegram`, `/webhooks/slack/:targetId` and
`/webhooks/teams/:targetId` are forwarded to this service — the path-forwarding rule lives in
`isWorkflowApprovalReaderRoute` in `webhook-proxy/src/server.ts`; the proxy
deployment is
`../deploy/base/webhook-ingress/webhook-proxy.yaml`).

Each Telegram request goes through: 1 MB body cap → provider auth → rate limit
→ parse → normalize → dispatch. No request consumes a rate-limit bucket before
it authenticates. An authenticated Telegram request consumes the one bucket of
the medium (`telegram`), because the Telegram webhook secret names no target. A
Teams request goes through 1 MB body cap → provider auth → parse → tenant check
→ gate (see **Teams message** below) → rate limit → dispatch. It consumes its
target's bucket (`teams:<target id>`) once, only when the reader acts on it (a
hand-off of a message, an enrollment or a file consent, or a decision), so
messages the reader ignores do not spend it; a repeated delivery does. A mention
that opens a thread is charged before control-api is asked about the thread, so
a mention refused with `429` starts no follow-up; it is charged also when it has
no other content or when that call fails. A Slack
request goes through 1 MB body cap → provider auth → `X-Slack-Retry-Num` check
(a malformed one is answered `400 invalid_slack_retry_num`) → parse → normalize, and
consumes its channel's bucket (`slack:<channel ref>`, the communication channel
control-api resolved, so every target id of one channel shares it) only when the
reader acts on it (a hand-off or a decision), so the bot's own posts and
unauthenticated requests never spend it. A repeated delivery of one event is acted on, so it
spends the bucket too.
Normalized payloads become one of:

- **Decision** — Telegram `callback_query` data or Slack `block_actions` value,
  in verbose form `approve:<uuid>[:sandbox-recipes/<recipe>][:<channelAlias>]`
  (also `deny`/`approved`/`denied`/`reject`/`rejected`) or compact form
  `a:<22-char base64url uuid>:<recipe|~alias>[:<channelAlias>]` (`d:` = deny).
  The decision is POSTed to
  `{mcpHost}/v1/runtime/workflow-approvals/decide` with `x-clerum-edge-*`
  identity headers. Target base URLs come from configured targets
  (env/file) or are derived from the host ref
  (`sandbox-recipes/<recipe>` → `wf-<recipe>-mcp-host.sandbox-recipes.svc.cluster.local`,
  plain agent refs → `<hostRef>.mcp-host.svc.cluster.local`; service names
  over 63 chars fall back to a truncated stem plus an 8-char hash). Route
  hints are DNS routing only, never authorization.
- **Enrollment** — Telegram `/start <nonce>` or Slack `verify <6-digit code>`
  (or the `workflow_approval_link:<code>` button). Telegram enrollments are
  confirmed directly on the mcp-host
  (`/v1/runtime/workflow-approval-mediums/link-sessions/confirm`), resolving
  the CommunicationChannel ref via control-api first; Slack enrollments are
  handed off to the per-host channel-reader.
- **Slack message** — ordinary channel messages for the bot (a 1:1 DM always
  passes; in a channel or group DM a message passes when its text mentions the
  target's own bot in any position, the `botUserId` that control-api's
  verify-signature reads with Slack `auth.test`, or, for a reply in a thread,
  when verify-signature answers `threadState: 'sole'`, meaning this bot follows
  that thread alone; a mention of anyone else does not count, and the stored
  `replyOnlyWhenMentioned` is not read)
  are handed off to `channel-reader-{host}:8099/internal/slack/handoff` with a
  bearer handoff token. A typed approval command (`/approve`, `/approve always`,
  `/deny`, their `\` forms, and `/approve <target>` / `/deny <target>`) is
  recognised on the text left after every mention of the own bot is removed,
  and is handed off as that command text in every conversation; the hand-off's `mentionedTargetBot` says whether the text mentioned the
  own bot, and channel-reader answers a command without it with a notice,
  except in a 1:1 DM, where it decides. The reader asks verify-signature for the bot identity
  (`botIdentity: 'required'`) only for a human message, the only payload it
  matches against the bot's mentions; an answer to that request without
  `botUserId` is refused with `502 slack_bot_user_id_missing`. Every other
  payload (`url_verification` challenges, button clicks, other events, a body
  that does not parse) is verified with `botIdentity: 'not_required'`, so it
  needs neither the bot token nor `auth.test`. Whatever the identity request,
  a verify-signature answer without a non-empty `communicationChannelRef` is
  refused with `502 channel_ref_missing`, and one without a non-empty `hostRef`
  with `502 control_api_target_incomplete`. A Teams target resolve answer is
  refused the same way, and also with `502 control_api_target_incomplete` when
  it lacks `providerWorkspaceId`.
- **Teams message** — handed off to
  `channel-reader-{host}:8099/internal/teams/handoff` with the same token. Only
  `message` and `invoke` activities are read; every other type is answered
  `200` and ignored. A pressed button, and any `invoke`, is acted on wherever it
  comes from. A message is acted on when:
  - it is in a personal chat;
  - it names the bot: a `mention` entity of the bot itself or, in a group chat, a
    quote of one of the bot's messages. A mention of a person, a team or another
    bot does not count, and the stored `replyOnlyWhenMentioned` is not read;
  - it is a reply in a channel thread that the bot follows alone. control-api
    answers that (`threadState: 'sole'`).

  A typed approval command that does not name the bot is handed off from any
  conversation with `mentionedTargetBot: false`, and channel-reader answers it
  with a notice. `verify <6-digit code>` enrolls only in a personal chat or with
  the bot's own mention; anywhere else, or next to somebody else's mention, it
  is ignored and never reaches the agent. A typed action value (`approve:<uuid>`,
  `tool:…`, `workflow_result_run:<uuid>`) acts only in a personal chat or when
  the message names the bot. A message that is only a mention is not handed
  off; in a channel it can still make the bot follow the thread. The reader
  answers it with a notice (see [Notices to the sender](#notices-to-the-sender)).

  For a channel message with the bot's own mention, and for every other reply in
  a channel thread except a button press and a typed approval command that does
  not name the bot, the reader calls control-api's
  `teams-targets/:targetId/thread-participation` once, which records what the
  message means for the thread and answers its state. The request carries the
  sender of the activity (`from.id`, `from.aadObjectId`, the conversation id and
  the service URL): a mention starts the follow-up only when its sender has
  access to the bot, and control-api checks that. The call takes at most
  `WORKFLOW_APPROVAL_READER_CONTROL_API_TIMEOUT_MS`, and ends within 9.5 s of the
  request's arrival (`TEAMS_THREAD_STATE_DEADLINE_MS`). When it fails, a message
  that names this bot and no other bot is still acted on; any other is answered
  `502 teams_thread_participation_failed` and is not marked as seen; it spends
  no rate limit unless it is a mention that opens a thread. A mention that is acted on after a failed call may not be
  recorded; the thread is then not followed until a later mention by a person
  with access.

Slack and Teams button decisions are acknowledged with `200` immediately and
submitted in the background, once. The original message is updated when the
decision is recorded, or when the click finds the approval no longer pending.
Any other result is sent as a separate message through control-api's target
proxy endpoints, and the original message keeps its buttons. For a decision
made inside a thread that message goes to the same thread; for a top-level one
the channel's reply-in-threads setting decides (Slack and Teams). In a Teams 1:1
or group chat the message is always a reply. A decision is submitted once; the
reader does not send it again.

Slack hand-offs (messages, enrollments, and clicks handed to channel-reader)
are answered only after the hand-off ends, within a 2.5 s budget from the
request's arrival (`SLACK_ACK_BUDGET_MS`). Signature verification may use that
budget minus 1 s (`SLACK_HANDOFF_RESERVE_MS`); the hand-off uses what is left.
A retryable failure (channel-reader unreachable or not answering in time, a
`503` from channel-reader, such as `slack_adapter_unavailable` when it has no
Slack adapter that can deliver, a `500` when its handler threw, or the budget
spent) answers
`503 channel_reader_retry`, so Slack delivers the event again. At Slack's last retry of an Events API delivery
(`X-Slack-Retry-Num` of `SLACK_LAST_RETRY_NUM`, 3, or more) Slack sends the event
no more, so the same failure answers `200` and logs the error
`slack_handoff_dropped`; a click is never capped, since Slack never retries one.
Any other end answers `200`, including channel-reader's
`429 conversation_queue_saturated` for a full conversation queue. The reader reads
Slack's `X-Slack-Retry-Num` header (0 when absent) for the last-retry cap and the
`slack_rate_limited` log; no hand-off carries it. On any Slack request, a header that is not a non-negative
integer is refused with `400 invalid_slack_retry_num`.

Measurement: two `info` records time the Slack path. `slack_verify_duration`
is written once per signature verification, unless control-api is not
configured (`outcome` `ok`, `refused`, `refused_target`, `deadline`, `timeout`
or `error`); `slack_handoff_duration` once per Slack hand-off
(`kind` `message` or `enrollment`: an enrollment click counts as an enrollment,
any other click as a message; `outcome`
`ok`, `retryable`, `definitive` or `crashed`). Each carries `durationMs` and the
`waitMs` it was given: a duration is cut off at its `waitMs`, and
`SLACK_ACK_BUDGET_MS - SLACK_HANDOFF_RESERVE_MS - waitMs` (verification) or
`SLACK_ACK_BUDGET_MS - waitMs` (hand-off) is the time already spent before it.
Neither record carries a token, a signature, a body or a Slack user or channel id.

## Notices to the sender

The reader itself tells the sender about three messages that do not reach the
agent. It answers the webhook first, exactly as without a notice, and then sends
the notice through control-api's target proxy endpoints, in the conversation or
thread of the message:

- **Lost message**: the hand-off of a message that addresses the bot failed or
  crashed, and the provider will not deliver it again (Slack: a definitive
  failure, a crash, or a retryable failure at the last retry; Teams: any failure,
  because Teams already got its `200`).
- **Unconfirmed code**: the same for a `verify` command. The text does not say
  whether the account was linked, because the code may have been used.
- **Only a mention**: a message that holds the bot's mention and nothing the
  agent could read. In Slack it is sent for the `message` event only, never for
  its `app_mention` copy, and not in a 1:1 DM, where the mention alone is handed
  off as typed. The reader hands nothing off here, so such a message does not
  spend the rate limit, except a Teams mention that opens a thread, which is
  charged before control-api is asked about the thread.

A message addresses the bot when it names the bot or is in a one-to-one chat. No
notice is sent for a button press, for a message that does not address the bot,
for `429 conversation_queue_saturated` (channel-reader tells the sender once), for
`400 unsupported_handoff_kind` (the attachment notice answers it), or for a request
that the reader itself refuses, such as `429 rate_limited` or the
`502 teams_thread_participation_failed` of a failed thread read. channel-reader gives
those first two answers to a message only, never to a `verify`.

The first two are sent at most once a minute per channel, conversation and person,
so one person's notice does not leave another without an answer; each of them follows
a request that passed the rate limit. The third is sent at most once a minute per channel and
conversation, whoever wrote. The record is in memory, so a restart forgets it. A
notice that fails is logged and not sent again.

## Slack message edits

An edited message is a new event: its id is `<ts>:edited:<edited.ts>`, the same
for the `message` and `app_mention` copies of one edit, and the agent runs again
for it. An edit whose text did not change, or without `edited`, is dropped.

## Configuration

| Variable                                                     | Explanation                                                                                                                                                               | Default                             |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `WORKFLOW_APPROVAL_READER_PORT`                              | HTTP listen port.                                                                                                                                                         | `8098`                              |
| `WORKFLOW_APPROVAL_READER_ENABLED_MEDIA`                     | Comma-separated media; `telegram`, `slack` and `teams` are accepted.                                                                                                      | `telegram,slack,teams`              |
| `WORKFLOW_APPROVAL_READER_TELEGRAM_SECRET`                   | Expected `x-telegram-bot-api-secret-token` value; unset means all Telegram requests 401.                                                                                  | —                                   |
| `WORKFLOW_APPROVAL_READER_MCP_HOST_TARGETS`                  | Semicolon list of `hostRef=baseUrl` workflow-runtime targets.                                                                                                             | —                                   |
| `WORKFLOW_APPROVAL_READER_MCP_HOST_TARGETS_FILE`             | File with the same `hostRef=baseUrl` format (mounted ConfigMap in-cluster).                                                                                               | —                                   |
| `WORKFLOW_APPROVAL_READER_MCP_HOST_BASE_URL` / `_REF`        | Primary mcp-host fallback target (`MCP_HOST_BASE_URL`/`MCP_HOST_REF` also read).                                                                                          | —                                   |
| `WORKFLOW_APPROVAL_READER_MCP_HOST_TIMEOUT_MS`               | Timeout for decision/enrollment calls to mcp-hosts.                                                                                                                       | `5000`                              |
| `WORKFLOW_APPROVAL_READER_CONTROL_API_BASE_URL`              | control-api base URL for Slack verification, can-approve, and channel-ref resolution.                                                                                     | — (disables control-api calls)      |
| `WORKFLOW_APPROVAL_READER_CONTROL_API_TOKEN`                 | Static bearer token for control-api internal endpoints.                                                                                                                   | —                                   |
| `WORKFLOW_APPROVAL_READER_CONTROL_API_TIMEOUT_MS`            | Timeout for control-api calls; Slack signature verification is bounded by the Slack answer budget instead, and the Teams thread-participation call also by what is left of 9.5 s.                                                                                                                                            | `4000`                              |
| `WORKFLOW_APPROVAL_READER_RATE_LIMIT_WINDOW_MS`              | Fixed rate-limit window.                                                                                                                                                  | `60000`                             |
| `WORKFLOW_APPROVAL_READER_RATE_LIMIT_MAX_REQUESTS`           | Max authenticated requests per window per key (`slack:<channel ref>`, `teams:<target id>`, `telegram`).                                                                   | `120`                               |
| `WORKFLOW_APPROVAL_READER_CHANNEL_READER_URL_TEMPLATE`       | Per-host channel-reader URL template (`{host}` is replaced with the host ref).                                                                                            | `http://channel-reader-{host}:8099` |
| `WORKFLOW_APPROVAL_READER_CHANNEL_READER_HANDOFF_TOKEN`      | Bearer token for channel-reader handoff; unset disables Slack handoff (the reader logs `channel_reader_handoff_not_configured` and answers Slack 200, since a retry cannot succeed). | —                                   |
| `WORKFLOW_APPROVAL_READER_CHANNEL_READER_HANDOFF_TIMEOUT_MS` | Timeout for Teams channel-reader handoff calls; Slack handoffs are bounded by the Slack answer budget instead.                                                                                                                                 | `WORKFLOW_APPROVAL_READER_MCP_HOST_MESSAGE_TIMEOUT_MS` (`120000`) |
| `WORKFLOW_APPROVAL_READER_SLACK_SIGNING_SECRET`              | Loaded into config but currently unused — Slack verification is delegated to control-api.                                                                                 | —                                   |
| `WORKFLOW_APPROVAL_READER_MCP_HOST_MESSAGE_TIMEOUT_MS`       | Default for `WORKFLOW_APPROVAL_READER_CHANNEL_READER_HANDOFF_TIMEOUT_MS`; not read anywhere else on the request path.                                                     | `120000`                            |

## Ports

- `8098` — HTTP: `/health` probes and `/webhooks/*`. Only port exposed.

## Security

- **Telegram auth**: constant-time comparison (`crypto.timingSafeEqual`) of the
  `x-telegram-bot-api-secret-token` header against the configured secret.
- **Slack auth**: per-target signature verification is delegated to control-api
  (timestamp, signature, and raw body are sent to an internal verify endpoint);
  the verified target's workspace ID is then cross-checked against the payload
  `team_id` — mismatch returns `403 slack_workspace_mismatch`.
- **Fail-safe can-approve pre-check**: decisions carrying a `channelAlias`
  trigger a control-api `can-approve` check before forwarding; `false` or
  any control-api error means the decision is **not** forwarded (`403`). The
  check is skipped when control-api is not configured — the authoritative
  binding is enforced again by control-api at transmission time.
- **Abuse controls**: fixed-window in-memory rate limit (`429`) on authenticated
  requests only, keyed per Slack channel or per Teams target (both consumed only
  by requests the reader acts on), or once for Telegram; a bucket whose window
  has ended starts a new window when it is next consumed, and a sweep that runs
  at most once per window deletes the buckets whose window has ended. A Slack
  request refused by a spent bucket is logged as `slack_rate_limited`, at error
  level on Slack's last retry and at warn level otherwise. The reader has no
  request-rate bound before authentication: `webhook-proxy` limits the requests
  of each client address before it forwards them, and a bound on unauthenticated
  traffic spread over many addresses belongs at the edge, see
  `docs/deploy/production.md`, section "How users reach the platform",
  paragraph "Rate-limit the webhook hostname at the edge". The other controls
  are a 1 MB body cap (`413`) and a 10-minute provider-event dedupe — applied to Teams
  enrollment, message and file-consent events, keyed by the channel that
  control-api resolved and the provider event id, so one event delivered to two
  channels is processed once at each, and two URL spellings of one channel count
  as one. The reader does not dedupe Slack deliveries: every Slack delivery that
  passes admission is handed off, and channel-reader decides whether its event
  was already accepted. Decision callbacks (Telegram `callback_query`, Slack
  `block_actions`) are not deduped by the reader either. The rate limit and the
  Teams dedupe are in-memory and best-effort: they reset on restart, so
  downstream approval handling must stay idempotent and authorization-backed.
- **Network**: NetworkPolicy restricts ingress on 8098 to `webhook-proxy` pods
  and the `ingress-nginx` namespace; dedicated egress policies cover mcp-host,
  control-api, and channel-reader.
- **Supply chain**: zero runtime npm dependencies (Node >= 24 stdlib only);
  runs as non-root with a read-only root filesystem and all capabilities
  dropped.

## Testing

```bash
npm install
npm test   # vitest
```

Covers provider auth, decision/enrollment/message normalization, rate
limiting, dedupe, and the control-api / mcp-host / channel-reader clients.

## Deployment

Manifests live in `../deploy/base/channels/workflow-approval-request-reader/`
(Deployment, Service, ConfigMap, ServiceAccount) with NetworkPolicies in
`../deploy/base/channels/networkpolicies/`. Secrets (Telegram webhook secret,
control-api token, channel-reader handoff token) come from the
`workflow-approval-request-reader-credentials` Secret.

For a release that changes the Slack path, deploy channel-reader to every Host
first, then this reader.
[Upgrade order in Connect Slack](../docs/how-to/connect-slack.md#upgrade-order)
gives the full order and what each mix of versions does.

For the release that adds Teams thread replies, the order is control-api, then
this reader, then channel-reader and mcp-host, and last the Teams app
permissions that deliver messages without a mention. Where a team or chat has
already accepted them, channel-reader goes to every Host before this reader:
this reader hands a typed approval command that names no bot to channel-reader,
and only the new channel-reader refuses it. With an older control-api this
reader gets no thread state: a message that names only this bot is still
handled, and every other message that needs the state gets `502`. With
channel-reader updated before this reader, every typed approval command in a
Teams channel or group chat is refused with a notice until this reader is
updated; the buttons keep working.

Once a team has accepted the new permission, fix a defect of this release
forward; do not roll this reader back. The permission stays in the team, so
Teams keeps delivering every channel message, and the earlier reader decides
with its own rules: it acts on a message that mentions anybody, a person or
another bot included, and on a tool action or a result download that somebody
types without a mention. Before the first team accepts the permission, the
reader can be rolled back as described below.

An edit, in DMs too, runs the agent again ([Slack message edits](#slack-message-edits)); a Slack channel stored with `replyOnlyWhenMentioned: false` now answers only a mention, a DM, or a reply in a thread it follows alone ([Connect Slack](../docs/how-to/connect-slack.md#upgrading-from-before-slack-threads)).

This reader sends `opensThread` with every verify-signature request for a
message or mention from a person, and refuses an answer without a known
`threadState` with `502 slack_thread_state_missing`. A control-api from before
the release that adds Slack threads does not send it, so while that control-api
runs with this reader (deployed before it, or left after control-api is rolled
back on its own) those messages, `verify` codes included, do not reach the
agent; `url_verification` challenges, button clicks and other events keep
working. Deploy control-api first, and to roll the release back, roll back this
reader before control-api.

Never roll the reader back this way once a team has accepted the permission
above. Before rolling it back to a version from before the release that adds
Slack threads, set `replyOnlyWhenMentioned: true` on every Slack and Teams
channel whose stored value is not `true`. That reader answers every message of
a channel whose stored value is not `true`; channels created since the release
store no value, and Control UI no longer shows the option. List the values:

```bash
kubectl -n <namespace> get communicationchannels -o custom-columns=NAME:.metadata.name,SLACK:.spec.slackSettings.replyOnlyWhenMentioned,TEAMS:.spec.teamsSettings.replyOnlyWhenMentioned
```

Set it on each Slack channel whose `SLACK` value is not `true`, and on each
Teams channel whose `TEAMS` value is not `true`:

```bash
kubectl -n <namespace> patch communicationchannel <name> --type merge -p '{"spec":{"slackSettings":{"replyOnlyWhenMentioned":true}}}'
kubectl -n <namespace> patch communicationchannel <name> --type merge -p '{"spec":{"teamsSettings":{"replyOnlyWhenMentioned":true}}}'
```

Apply each patch only to a channel that already has that provider:
`slackSettings.replyOnlyWhenMentioned` alone makes a channel a Slack channel
for control-api (`hasSlackProviderEnabled` in
`workflowApprovalMediumSlackVerificationService.ts`),
and `teamsSettings.replyOnlyWhenMentioned` alone makes it a Teams channel
(`workflowApprovalMediumTeamsVerificationService.ts`).
