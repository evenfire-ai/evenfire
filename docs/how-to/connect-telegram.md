# How to: connect Telegram

Reach an evenfire agent from Telegram.

## On minikube (quickstart stack)

1. Complete the [Quickstart](../get-started/quickstart.md) so the platform runs.
2. Create a bot via [@BotFather](https://t.me/BotFather); copy the bot token.
3. In the Control UI, open **External Channels** (`/external-channels`) →
   **Create**, pick your Host and the Telegram provider, enter the bot handle,
   paste the bot token as the write-only credential, and grant access to the
   users who may use it. See
   [In the Control UI](#in-the-control-ui) below.
4. Message the bot from the allowed user account.

Putting `CLERUM_TELEGRAM_BOT_TOKEN` / `CLERUM_TELEGRAM_USER_ID` in `.env` and
re-running `make minikube-setup` does **not** enable Telegram: setup no longer
writes channel credentials from `.env`, and the default minikube
`CommunicationChannel` declares no Telegram entry. channel-reader reads those
variables only in its standalone dev mode.

`channel-reader` polls Telegram and forwards allowed senders to `mcp-host`.
Users not in the allowlist are dropped.

## Any cluster (CRD path)

Telegram is declared as a `CommunicationChannel` CRD bound to a `Host`, with
the bot token in a platform-managed Secret.

1. Deploy the stack ([Minikube guide](../deploy/minikube.md) for local).
2. Create or edit a `CommunicationChannel` (see
   [CRD reference](../crds/communicationchannel.md) and
   [examples](../../charts/clerum-crds/examples/channels.yaml)).
3. Point `Host.spec.channels` at that channel.
4. Store the bot token in the Secret / channel credentials path your overlay
   expects (see service README for `channel-reader`).

Example shape:

```yaml
apiVersion: clerum.io/v1alpha1
kind: CommunicationChannel
metadata:
  name: all-channels
spec:
  hostRef: 'chatllm'
  telegram:
    - channelId: 'telegram-general'
      chatType: 'group' # required — private | group | supergroup
      userIds: ['123456789'] # allowed senders
```

Both `channelId` and `chatType` are required on every `telegram[]` entry; the
API server rejects the resource without them.

## In the Control UI

External Channels → `/external-channels` → **Create** builds the same
`CommunicationChannel` resource as the CRD path above: pick the host, the
Telegram provider, add the bot token as a write-only credential, and grant
access to specific users/teams — writing `spec.access.users` /
`spec.access.teams` (distinct from the legacy per-entry `telegram[].userIds`
pre-filter). See [Control UI](../surfaces/control-ui.md).

## Approvals over Telegram

A Telegram session runs at `allow_all` unless the Host's ceiling or the
Telegram cap is lower (see
[Configure approvals](configure-approvals.md#approval-modes)). At `allow_all`
it has no approval step: a guardrail `ask` and a `cron_manage` `create` or
`enable` on a stateless Host are refused, and every other tool call runs with
no approval message.

In Telegram the approval mode is fixed. A message that is exactly
`approval-mode manual`, `approval-mode auto` or `approval-mode allow-all`,
also when it starts with a mention of the bot (`@<bot username>`), is not sent
to the agent and changes nothing; the Host answers
`Approval mode is fixed at allow_all on this channel and cannot be changed. Effective mode is <mode>.`,
where the mode is the lowest of `allow_all`, the Host ceiling and the sender's
channel cap.

A tool approval arrives with inline **Approve / Deny** buttons (or a typed
`/approve` / `/deny`) when the ceiling or the Telegram cap keeps the session
below `allow_all` and approval policy enables Telegram approvers. A workflow
approval does not depend on the session's mode. Callbacks are
signature-checked and authorized before a decision is applied.

In a group or supergroup, a typed `/approve` or `/deny`, the workflow forms
`/approve <recipe>` and `/deny <recipe>` included, decides when its text names
the receiving bot, for example `/approve@<bot username>`, with no space before
the @. A command that names no bot decides nothing and gets a notice that shows
both forms: "In a group, approval commands must name this bot: send
/approve@<bot username> or /deny@<bot username>, with no space before the @,
or use the buttons on the approval message.", where `<bot username>` is the
receiving bot's username. Sending a command as a reply to a message, the bot's
own included, does not address the bot: a command that names no bot gets the
same notice when it is sent as a reply. `/approve@<another bot>` is ignored. A
message that starts with another bot's mention (`@<another bot> /approve`) is
not an approval command: it is an ordinary message, so it never decides an
approval.

In a group, the approval message names the bot and shows the two commands next
to its buttons: a tool approval ends with "Send /approve@<bot username> or
/deny@<bot username>, or use the buttons.", and a workflow approval with "Send
/approve@<bot username> to continue or /deny@<bot username> to cancel, or use
the buttons.". When the bot's username is not known, the approval message ends
with "Use the approval buttons to continue or cancel." instead. When several
bots of the group receive the message that asks for the approval, the approval
message each bot posts never teaches another bot's commands: it names the bot
that posts it, or ends with "Use the approval buttons to continue or cancel.".
A command that names the bot decides whether you send it as a reply to the approval message
or as a new message. In a forum supergroup, send it in the topic of the
approval message. In a private chat the approval message shows the bare
commands, and a bare command decides.

When several approval messages wait for you in one chat (in a forum, in one
topic), send the command as a reply to the approval message you mean: it
decides that approval. A command sent as a new message, or as a reply to a
message the bot did not send, decides nothing and gets the notice "More than one
approval is waiting here. Use the buttons on the approval message you mean, or
reply to that message with the command."; every approval keeps waiting, and the
buttons on each approval message decide that approval. When only one approval
waits for you, a command sent as a new message, or as a reply to a message the
bot did not send, decides it. A command sent as a reply to any other message of
the bot, for example an approval message that was already decided, decides
nothing while an approval waits for you, and gets the notice "The message you
replied to has no approval waiting. Use the buttons on a current approval
message, or reply to that message with the command."; every approval keeps
waiting. In a forum topic, a message that replies to nothing counts as a new
message. The confirmation of a typed command names the
tool, for example "Approved `Shell`. Processing...", when the tool's display
name came with the approval request; otherwise it reads "Approved.
Processing...".

## Upgrade order

A release that changes the Telegram approval commands deploys `channel-reader`
before `mcp-host` (the Host pods). Each order leaves a window until the second
service is deployed:

- **New `mcp-host`, old `channel-reader`.** In a group or supergroup the
  approval message teaches `/approve@<bot username>` and
  `/deny@<bot username>`. A `channel-reader` from before that release does not
  read those forms as approval commands, so a typed `/approve@<bot username>`
  or `/deny@<bot username>` decides nothing: it reaches the agent as an
  ordinary message, or is ignored when the chat requires a mention and the
  command is not a reply to the bot. The Approve and Deny buttons keep working.
- **New `channel-reader`, old `mcp-host`** (the window this order leaves). The
  approval message keeps its earlier text with the bare commands: a tool
  approval ends with "Reply /approve or /deny to this message.", and a
  workflow approval with "Reply /approve to continue or /deny to cancel.". In a
  group or supergroup a bare command decides nothing and gets the notice quoted
  in [Approvals over Telegram](#approvals-over-telegram); a command that names
  the bot decides. When the old `mcp-host` refuses a decision because the
  request no longer waits, its answer carries no `approval_not_pending` code,
  so `channel-reader` keeps that request until its 10-minute cleanup, the end
  of the task, or a new approval message in the same conversation removes it.
  Until then a typed command that replies to that approval message, or that is
  sent while that request is the only one waiting, picks it again and gets the
  same refusal.

## Troubleshooting

| Symptom                        | Check                                                                       |
| ------------------------------ | --------------------------------------------------------------------------- |
| Bot never replies              | Token set in `.env`? channel-reader deployed and READY? `mcp-host` healthy? |
| Your messages ignored          | `CLERUM_TELEGRAM_USER_ID` / CRD `userIds` match your numeric id             |
| Channel looks wired but silent | Channel CRD `hostRef`, secrets, channel-reader logs, NetworkPolicies        |

More FAQ: [FAQ](../faq.md).
