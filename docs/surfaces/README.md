# UI Surfaces

evenfire's control plane is a set of `clerum.io` CRDs and APIs; humans never
touch that plane directly. Three UIs sit in front of it, each built for a
different person and each restricted to a different slice of the backend: the
Control UI governs the fleet, the Desktop App is how end users drive their
agents, and the Profile UI is the invited member's front door.

## Which surface is for me?

| Persona                             | Surface                                | Talks to                                                            | Cannot reach               |
| ------------------------------------ | --------------------------------------- | -------------------------------------------------------------------- | --------------------------- |
| Platform admin                      | [Control UI](control-ui.md)             | `control-api` → CRDs, secrets, usage                                  | `rpc-proxy`, agent runtime   |
| End user                            | [Desktop App](desktop-app.md)           | `external-rest-api` (session, scoped tokens), `rpc-proxy` (agents)   | `control-api`               |
| Invited member                      | [Profile UI](profile-ui.md)             | `external-rest-api`                                                  | `control-api`, `rpc-proxy`  |
| Channel user (Telegram/Slack/Email) | no UI — the chat app they already have | `channel-reader`                                                     | everything else             |

Invitation signup no longer requires deploying anything extra: self-hosted
control-api can send the invitation email via evenfire's shared registration
hub in **hosted mode** — see [Member invitations on
self-hosted](../how-to/member-invitations-self-hosted.md). The Desktop App's
own handoff step still calls `member-registration-service` directly, which is
not in this repo — see the
[`member-registration-service` gap](desktop-app.md#the-member-registration-service-gap)
for what still works without it.

## How the surfaces are wired

```mermaid
flowchart LR
    ADM([Platform admin]) --> CU["control-ui<br/>(console)"]
    USR([End user]) --> DA["desktop-app<br/>(client)"]
    MEM([Invited member]) --> PU["profile-ui"]

    CU --> CAPI["control-api"]
    CAPI --> CRD[("clerum.io CRDs")]

    DA --> ERA["external-rest-api"]
    DA --> RP["rpc-proxy<br/>(scoped JWTs)"]
    PU --> ERA
    RP --> MH["mcp-host<br/>(agent runtime)"]

    ERA -. "mints short-lived<br/>scoped RPC tokens via" .-> CAPI
```

## Why this split matters

The Desktop App never holds a `control-api` service token. It authenticates
through `external-rest-api`, which mints a short-lived, scope-narrowed RPC
access token, and the app can only reach `rpc-proxy` with it (source:
`desktop-app/README.md` § Security Model). The Control UI is the inverse: it
reaches `control-api` and nothing else, and every dashboard page sits behind
an admin login — it is not an open dashboard (source: `control-ui/README.md`
§ Authentication). Neither surface can act as the other: an end user's
Desktop App session cannot reach secrets, cost records, or the admin control
plane — its only CRD read is the access-checked `WorkflowRecipe` passthrough —
and an admin's Control UI session cannot invoke agents through `rpc-proxy`.
With [unified accounts](../deploy/unified-accounts.md) an administrator can use
both with the same account, and the two sessions stay separate.

## Where the surfaces are not the answer

Channel users — people talking to an agent over Telegram, Slack, or email —
never touch any of these UIs. Their messages reach the platform through
`channel-reader`, and when a tool call needs a human decision, the approval
arrives right in that same conversation: a typed command (`/approve` /
`/deny`) on any channel (on Slack, `@bot /approve` works in every conversation; without the mention a command works only in a 1:1 DM, typed with a backslash: `\approve`, `\deny`) (in a Telegram group or supergroup, a typed approval command decides when its text names the receiving bot, for example `/approve@<bot username>`; a command that names no bot gets a notice and decides nothing, also when it is sent as a reply), plus inline Approve/Deny buttons on Telegram and
Slack. Telegram, Slack and Teams sessions run at `allow_all` unless the Host
ceiling or that sender's channel cap is lower. At `allow_all` they have no
approval step: a guardrail `ask` and a `cron_manage` `create` or `enable` on a
stateless Host are refused, and every other tool call runs with no approval
message. See [Configure approvals](../how-to/configure-approvals.md).

## Next

- [Control UI](control-ui.md) — the admin console
- [Desktop App](desktop-app.md) — the end-user client
- [Profile UI](profile-ui.md) — the invited member's front door
