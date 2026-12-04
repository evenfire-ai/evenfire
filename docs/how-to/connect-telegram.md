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

When approval policy enables Telegram approvers, approval requests arrive with
inline **Approve / Deny** buttons (or a typed `/approve` / `/deny`); callbacks are
signature-checked and authorized before a decision is applied. See
[Configure approvals](configure-approvals.md).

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
with "Use the approval buttons to continue or cancel." instead. A command that
names the bot decides whether you send it as a reply to the approval message
or as a new message. In a forum supergroup, send it in the topic of the
approval message. In a private chat the approval message shows the bare
commands, and a bare command decides.

When several approval messages wait for you in one chat (in a forum, in one
topic), a typed command decides one of them, normally the most recent; use the
buttons on the message you mean.

## Troubleshooting

| Symptom                        | Check                                                                       |
| ------------------------------ | --------------------------------------------------------------------------- |
| Bot never replies              | Token set in `.env`? channel-reader deployed and READY? `mcp-host` healthy? |
| Your messages ignored          | `CLERUM_TELEGRAM_USER_ID` / CRD `userIds` match your numeric id             |
| Channel looks wired but silent | Channel CRD `hostRef`, secrets, channel-reader logs, NetworkPolicies        |

More FAQ: [FAQ](../faq.md).
