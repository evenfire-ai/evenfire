# CommunicationChannel CRD Reference

**API Group:** `clerum.io`
**Version:** `v1alpha1`
**Scope:** Namespaced
**Short name:** `channel`
**Watched by:** channel-reader (filtered by `hostRef`)

## Purpose

CommunicationChannel defines the communication channels of an agent (Telegram,
Email, Slack, Microsoft Teams) and who can talk to the agent there: `spec.access` for
Telegram, Slack and Teams, and the address list of each group for Email. The channel-reader service
watches these CRDs, receives the new messages of each configured channel, and
forwards to the mcp-host those whose sender may talk to the agent.
Telegram personal approval accounts are verified separately from Profile UI.

## Spec Fields

### Core

| Field                       | Type     | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.hostRef`              | string   | yes      | Reference to the Host this channel configuration belongs to. The channel-reader uses this to filter which channels it processes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `spec.credentialsSecretRef` | object   | no       | Reference (`{ name }`) to a Secret in the `channels` namespace holding provider credentials for this channel — keyed by type: `telegram-bot-token`, `slack-bot-token`, `slack-signing-secret`, `teams-app-password`, `email-username`, `email-password`. Must name the channel's own Secret, `cc-<ccname>-credentials`, which is auto-created when credentials are set via the Control UI. See [Credentials Secret name](#credentials-secret-name).                                                                                                                                                                                                                             |
| `spec.access`               | object   | no       | Who can talk to the agent in the Slack, Teams and Telegram conversations of this channel. In every mode the person must have the agent named by `hostRef`, directly or through a team. Being listed here does not give the agent.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `spec.access.mode`          | string   | no       | `workspace` or `members`. `workspace` admits every person who has the agent and does not read `users` and `teams`. `members` admits only the people who have the agent and are listed in `users`, or belong to a team listed in `teams`. A channel without a mode works as `members`. An update through control-api that sends neither a mode nor `accessChange` keeps the stored mode, so a list sent that way does not restrict an open channel: send `mode: members`. See [Change the access through control-api](#change-the-access-through-control-api). control-api refuses `workspace` on a channel that has `spec.email`, because email admits senders by its own list. |
| `spec.access.users`         | string[] | no       | Ids of the Evenfire users admitted in `members` mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `spec.access.teams`         | string[] | no       | Ids of the Evenfire teams admitted in `members` mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

#### Credentials Secret name

A channel must name its own Secret, `cc-<ccname>-credentials`. Two channels
cannot share one.

- host-context-controller (HCC) grants the Host's channel-reader `get` on that
  name only. For a channel that names another Secret, HCC grants nothing and
  writes the `SecretResolved` condition with status `False` and reason
  `ReaderAccessNotGranted`.
- control-api answers 400 to a create or an update whose
  `spec.credentialsSecretRef` names another Secret, and to an update without a
  ref when the stored one names another Secret. The credentials routes
  (`PUT` and key `DELETE`) answer 409 with code
  `communication_channel_credentials_secret_ref_foreign`. Deleting the channel
  leaves the other Secret in place.
- The Host's channel-reader refuses a channel that names another Secret, also
  when that Secret belongs to another channel of the Host. It does not read the
  Secret and leaves the channel out, so the agent neither receives nor answers
  messages on that channel.
- control-api does not refuse a stored reference to another Secret. Until you
  repair it, control-api still reads that Secret, for example to send approval
  notifications and to check Slack signatures.

To repair a channel that names another Secret, create its own Secret first and
then point the channel at it. The steps are the same before and after the
upgrade to this release. Do not delete the channel to repair it: an earlier
control-api also deletes the Secret that the channel names, even when other
channels use it.

1. Copy the provider credentials into the channel's own Secret. Leave out of the
   list the keys of providers that this channel does not use:

   ```bash
   KCTX='<kubectl context of the cluster>'
   NAMESPACE='channels'   # the namespace of the CommunicationChannel
   CHANNEL='<ccname>'
   OTHER_SECRET='<name in spec.credentialsSecretRef>'
   kubectl --context "$KCTX" -n "$NAMESPACE" get secret "$OTHER_SECRET" -o json \
     | jq --arg name "cc-$CHANNEL-credentials" '{apiVersion, kind, type: "Opaque",
         metadata: {name: $name, namespace: .metadata.namespace},
         data: (.data | with_entries(select(.key | IN(
           "telegram-bot-token", "slack-bot-token", "slack-signing-secret",
           "teams-app-password", "email-username", "email-password"))))}' \
     | kubectl --context "$KCTX" create -f -
   ```

   If `kubectl create` answers `AlreadyExists`, the channel already has its own
   Secret. Whether you copied it or it already existed, check before step 2 that
   the Secret holds the channel's provider keys with their current values: a
   Secret without them leaves the channel without credentials. If the other
   Secret does not exist, create `cc-<ccname>-credentials` (type `Opaque`) with
   the channel's provider keys instead of copying it.

2. Point the channel at its own Secret:

   ```bash
   kubectl --context "$KCTX" -n "$NAMESPACE" patch communicationchannels.clerum.io "$CHANNEL" \
     --type merge -p "{\"spec\":{\"credentialsSecretRef\":{\"name\":\"cc-$CHANNEL-credentials\"}}}"
   ```

The other Secret stays in place. The edit page in Control UI cannot make this
repair, because it sends the stored reference back.

A channel with a dot in its name cannot be repaired: the CRD accepts no dot in
`spec.credentialsSecretRef.name`, so step 2 is refused. Delete that channel with
`kubectl`, which leaves the Secret it names in place, and create it again under a
name without a dot. The Slack and Teams webhook URLs contain the channel name, so
copy the new URL into the provider's settings.

#### Change the access through control-api

The body of `POST /api/v1/admin/communication-channels` and
`PUT /api/v1/admin/communication-channels/<name>` accepts `accessChange` next to
`spec`. It is part of the request only and is not stored in the channel.

An update that changes the access sends the access that the operator saw and the
new one:

```json
{
  "spec": { "hostRef": "chatllm" },
  "accessChange": {
    "base": { "hostRef": "chatllm", "mode": "members", "users": ["<user id>"], "teams": [] },
    "access": { "mode": "members", "users": ["<user id>", "<new user id>"], "teams": [] },
    "grantUsers": ["<new user id>"]
  }
}
```

`spec` is the whole spec of the channel, shortened here. An update replaces the
stored spec with it, except the conversation lists when the request has
[`settingsBase`](#change-the-settings-through-control-api).

| Field        | `PUT` | `POST` | Description                                                                                                                                                                                         |
| ------------ | ----- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `base`       | yes   | no     | The stored access as the client read it: `hostRef`, `mode`, `users` and `teams`. Required with `access`. Send `members` as the mode of a channel without one. The order of the ids does not matter. |
| `access`     | yes   | no     | The new access, which replaces the stored one whole. `users` and `teams` are required with mode `members` and refused with mode `workspace`.                                                        |
| `grantUsers` | yes   | yes    | Ids of the users who also get the agent. Each one must be in the new list, so the mode must be `members`. A `PUT` with these ids also needs `base` and `access`.                                    |
| `grantTeams` | yes   | yes    | The same for teams.                                                                                                                                                                                 |

- A `PUT` with `accessChange.access` takes the agent from `spec.hostRef` and
  ignores `spec.access`.
- A `PUT` with `accessChange` but without `access`, for example
  `"accessChange": {}`, keeps the stored agent and access, whatever `spec` says.
- A `PUT` without `accessChange` takes the agent and the list from `spec`. It can
  replace a list or restrict an open channel. It cannot open a channel or move an
  open channel to another agent.
- A `POST` takes the mode and the list from `spec.access`.

A save that opens a channel, or moves an open channel to another agent, gives the
agent to every active member. A save that keeps an open channel on its agent gives
it to nobody.

A successful save answers with the stored channel and these fields:

| Field                 | When it is present                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accessChangeApplied` | `true` when the request had `accessChange`. When it is missing from the answer to such a request, control-api is an earlier version and did not process the change. |
| `grantedEveryone`     | The save gave the agent to every active member. `agent` is the agent and `users` is how many members got it with this save.                                         |

With these answers the save is refused and gives the agent to nobody:

| Status and value                                | Meaning                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 409, `reason: access_base_changed`              | The stored agent, mode or list is not the one in `base`. Read the channel again.                                                                                                                                                                                                           |
| 409, `reason: access_change_required`           | A `PUT` without `accessChange` would open the channel or move an open channel to another agent. Send `accessChange` with `base` and `access`.                                                                                                                                              |
| 409, `reason: resource_changed`                 | The channel changed while it was being saved. Read it again.                                                                                                                                                                                                                               |
| 409, `code: communication_channel_crd_outdated` | The CRD of the cluster does not have a field of the request, so Kubernetes dropped it and control-api undid the write. For the access, this happens only with mode `workspace`: a channel without a mode works as `members`, so a dropped `members` loses nothing. Apply the current CRDs. |
| 422, `error: access_subject_not_found`          | A user in `grantUsers` is not an active member, or a team in `grantTeams` does not exist. `userIds` and `teamIds` list them.                                                                                                                                                               |
| 422, `errors`                                   | The request breaks a rule of this section, or the agent to give does not exist. Each entry has `field` and `message`.                                                                                                                                                                      |

A save that opens a Slack channel to everyone, or moves an open one to another
agent, also needs a Slack app with `users:read.email`. Its refusals are in
[The email permission of a channel open to everyone](../how-to/connect-slack.md#the-email-permission-of-a-channel-open-to-everyone).

#### Change the settings through control-api

People confirm conversations while an operator edits the channel. So that a save
does not undo what changed meanwhile,
`PUT /api/v1/admin/communication-channels/<name>` accepts two more fields next to
`spec`. Like `accessChange`, they are not stored. The Control UI sends
`settingsBase` with every save of a channel.

```json
{
  "spec": {
    "hostRef": "chatllm",
    "telegramSettings": { "botHandle": "@new_support_bot" }
  },
  "settingsBase": {
    "telegramSettings": { "botHandle": "@support_bot" }
  },
  "conversationRemoval": { "provider": "telegram", "channelId": "-1001234567890" }
}
```

| Field                 | Description                                                                                                                                                                                                                                                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settingsBase`        | The stored settings as the client read them: `telegramSettings`, `slackSettings`, `teamsSettings` and `email`, each copied whole. Leave out a block that the stored channel does not have: a missing block and an empty one are different. The order of the keys in an object does not matter; the order of the entries in a list does. |
| `conversationRemoval` | The one conversation to delete: `provider` is `telegram` or `teams`, and `channelId` is its exact id. Accepted only with `settingsBase`. A conversation that is no longer there is not an error.                                                                                                                                        |

With `settingsBase`:

- The save is refused when the stored settings are not the ones in it.
- control-api keeps the stored `telegram`, `teams` and `slack` lists and does not
  read the lists in `spec`. It removes only the conversation that
  `conversationRemoval` names.
- To turn off Telegram or Teams, send `spec` without `telegramSettings` or
  `teamsSettings`. The save is refused while the channel still has a conversation
  of that provider.

A `PUT` without `settingsBase` replaces the settings and the conversation lists
with the ones in `spec`, whatever changed since the client read them.

With these answers nothing is written:

| Status and value                          | Meaning                                                                                                                                                                                                            |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 409, `reason: settings_base_changed`      | The stored settings are not the ones in `settingsBase`. Read the channel again and apply your changes to it. When the access changed too, the answer is `access_base_changed`.                                     |
| 409, `reason: provider_has_conversations` | The save turns off Telegram or Teams, and the channel has a conversation of that provider, for example one confirmed a moment ago. Read the channel again. To turn the provider off, delete that conversation too. |
| 404                                       | The channel does not exist.                                                                                                                                                                                        |
| 422, `errors`                             | `settingsBase` or `conversationRemoval` has another shape than the one above, or `conversationRemoval` came without `settingsBase`. Each entry has `field` and `message`.                                          |

### Telegram

| Field                                    | Type                                | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------- | ----------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.telegram`                          | object[]                            | no       | List of Telegram channel groups.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `spec.telegram[].channelId`              | string                              | yes      | Identifier for this Telegram private chat, group, or supergroup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `spec.telegram[].chatType`               | `private`, `group`, or `supergroup` | yes      | Explicit Telegram chat type for this operational channel. `channel` cannot identify a personal approver and remains unsupported.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `spec.telegram[].userIds`                | string[]                            | no       | Optional transport pre-filter for Telegram user IDs. This does not verify personal accounts or authorize workflow actions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `spec.telegram[].title`                  | string                              | no       | Telegram chat title or private-chat display name captured at setup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `spec.telegram[].handle`                 | string                              | no       | Telegram username/handle captured at setup (no secrets).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `spec.telegram[].confirmedByUserId`      | string                              | no       | Clerum user ID that confirmed this conversation. Required for workflow approval authorization (see the upgrade note below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `spec.telegram[].confirmedAt`            | string (date-time)                  | no       | Time this conversation was confirmed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `spec.telegram[].replyOnlyWhenMentioned` | boolean                             | no       | If `true`, in groups and supergroups the bot only processes messages that @mention the bot, use a `text_mention` entity for the bot, or reply to the bot. Private chats are unaffected. Typed approval commands (`/approve`, `/approve always`, `/deny`, and the workflow forms `/approve <recipe>` and `/deny <recipe>`) are not filtered by this flag. In groups and supergroups a typed approval command decides when its text names this bot, whatever this flag says, for example `/approve@<bot username>`. A command that names no bot gets a notice and decides nothing; sending it as a reply to a message, the bot's own included, does not address the bot. `/approve@<another bot>` is ignored, and a message that starts with another bot's mention is an ordinary message, not an approval command. Private chats need no addressing. |

#### Telegram global settings

| Field                                          | Type    | Required | Description                                                                                                                                                                |
| ---------------------------------------------- | ------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.telegramSettings`                        | object  | no       | Global Telegram bot behavior for conversations confirmed later.                                                                                                            |
| `spec.telegramSettings.botHandle`              | string  | no       | Public Telegram bot handle (pattern `^@?[A-Za-z0-9_]{5,32}$`) shown to users during setup. Not a secret — the token stays in the credentials Secret.                       |
| `spec.telegramSettings.replyOnlyWhenMentioned` | boolean | no       | If `true`, group and supergroup messages must mention or reply to the bot. Typed approval commands follow the rule described for `spec.telegram[].replyOnlyWhenMentioned`. |

### Email

| Field                    | Type     | Required | Description                                                                               |
| ------------------------ | -------- | -------- | ----------------------------------------------------------------------------------------- |
| `spec.email`             | object[] | no       | List of Email channel groups.                                                             |
| `spec.email[].channelId` | string   | yes      | Mailbox/folder to read from (e.g. `INBOX`).                                               |
| `spec.email[].emails`    | string[] | yes      | Allowed email addresses for this group. Only messages from these addresses are processed. |

### Slack

`spec.slackSettings` configures Slack: it is on for the channel when
`workspaceId` or `botHandle` is set. Slack conversations are not listed: they do
not decide who can use the channel, which `spec.access` and the agent's grants
do. A `spec.slack` list alone does not turn Slack on. The list stays in the
schema for the channels that already store one, and for a rollback.

| Field                                 | Type     | Required       | Description                                                                                                                                                                                                                             |
| ------------------------------------- | -------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.slack`                          | object[] | no             | Slack conversations that earlier releases stored. No longer read, except to find the Slack app of a scheduled job that was stored without its channel. A confirmation adds no entry.                                                    |
| `spec.slack[].channelId`              | string   | yes            | Slack conversation ID (e.g. `C0123456789`, `D0123456789`, or `G0123456789`), or the channel name in an entry that has only `userNames`.                                                                                                 |
| `spec.slack[].workspaceId`            | string   | with `userIds` | Slack workspace/team ID of the conversation (e.g. `T0123456789`). Not read: the workspace of the channel is `spec.slackSettings.workspaceId`.                                                                                           |
| `spec.slack[].conversationType`       | string   | no             | Slack conversation type. A confirmation no longer writes it.                                                                                                                                                                            |
| `spec.slack[].title`                  | string   | no             | Slack conversation title. A confirmation no longer writes it.                                                                                                                                                                           |
| `spec.slack[].userIds`                | string[] | see below      | Slack user IDs that confirmed the conversation (e.g. `U0123456789`). They admit no one and approve nothing.                                                                                                                             |
| `spec.slack[].userNames`              | string[] | see below      | Slack usernames of an old allowlist. They admit no one and approve nothing.                                                                                                                                                             |
| `spec.slack[].replyOnlyWhenMentioned` | boolean  | no             | Deprecated and not read. Slack messages arrive through `workflow-approval-request-reader`, which decides whether to answer from the mentions and the thread, not from this setting or from `spec.slackSettings.replyOnlyWhenMentioned`. |

> **Schema constraint (`anyOf`).** `channelId` alone is not a valid entry. Every
> `slack[]` entry must additionally supply **either** `userIds` **and**
> `workspaceId`, **or** `userNames`. An entry with only `channelId` is rejected at
> admission.

#### Slack global settings

| Field                                       | Type             | Required | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------- | ---------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.slackSettings`                        | object           | no       | Public Slack app metadata and bot behavior. App secrets stay in `credentialsSecretRef`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `spec.slackSettings.workspaceId`            | string           | no       | Slack workspace/team ID of this channel (pattern `^T[A-Z0-9]+$`). When it is missing, the first Slack confirmation stores it. A confirmation never replaces a stored workspace.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `spec.slackSettings.botHandle`              | string           | no       | Slack App name shown to users during setup.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `spec.slackSettings.replyOnlyWhenMentioned` | boolean          | no       | Deprecated: no longer decides whether a message is answered, and the Slack reader does not read it. A stored value is kept for a previous release, which still reads it. A message in a channel or group DM is processed when it mentions the app, or when it is a follow-up in a thread this app follows alone and names no other bot; a message in a 1:1 DM needs no mention. Typed approval commands (`/approve`, `/deny`) need a mention of this bot in channels, group DMs and threads. In a 1:1 DM they need no mention; type them there with a backslash (`\approve`, `\deny`), because Slack takes a message that starts with `/` for a slash command. `@bot /approve` works everywhere.                                                                                                                                                                                               |
| `spec.slackSettings.replyInThreads`         | boolean          | no       | If `true`, app responses are posted in a thread for the triggering message and follow-ups in that thread continue there. If `false` or unset, responses are posted at the top level, except that a message sent inside a thread is answered in that thread, in a direct message too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `spec.slackSettings.readableExternalBots`   | array of strings | no       | Slack member IDs of bots outside Evenfire whose posts the app may read as context when it is mentioned in a thread or a channel; their posts never trigger the app. Each item matches `^[UW][A-Z0-9]{2,31}$` (a `B…` bot ID is refused), at most 50 items, no duplicates (`x-kubernetes-list-type: set`; control-api refuses a duplicate with 422). No default: unset or empty, no bot outside Evenfire is read. A listed bot's post is read only when Slack marks it as a bot post (`bot_id`). The IDs are not checked with Slack on save. A listed ID that belongs to a person removes that person's messages from the read unless the person is linked to an Evenfire user; a post by that ID that carries `bot_id`, sent through an app, is read as another bot's post. See [What the app reads when it is mentioned](../how-to/connect-slack.md#what-the-app-reads-when-it-is-mentioned). |

### Microsoft Teams

Teams messages arrive through the Bot Framework webhook (see
[Connect Microsoft Teams](../how-to/connect-teams.md)). Conversations are
recorded here as users confirm them.

| Field                                            | Type     | Required | Description                                                                                                                                                       |
| ------------------------------------------------ | -------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.teams`                                     | object[] | no       | List of confirmed Teams conversations.                                                                                                                            |
| `spec.teams[].channelId`                         | string   | yes      | Teams conversation ID from the Bot Framework activity.                                                                                                            |
| `spec.teams[].tenantId`                          | string   | yes      | Microsoft Entra tenant ID for the conversation.                                                                                                                   |
| `spec.teams[].serviceUrl`                        | string   | no       | Bot Framework service URL captured from the activity.                                                                                                             |
| `spec.teams[].conversationType`                  | string   | no       | `personal`, `groupChat`, or `channel`.                                                                                                                            |
| `spec.teams[].teamId` / `teamsChannelId`         | string   | no       | Team and channel IDs when the conversation is a team channel.                                                                                                     |
| `spec.teams[].userIds`                           | string[] | no       | Allowed Teams user IDs for this conversation.                                                                                                                     |
| `spec.teams[].title`                             | string   | no       | Conversation title captured at setup.                                                                                                                             |
| `spec.teams[].confirmedByUserId` / `confirmedAt` | string   | no       | evenfire user of the latest confirmation, and the time of the first one. A later confirmation replaces the user and keeps the time.                               |
| `spec.teams[].replyInThreads`                    | boolean  | no       | `false` answers a top-level post at the conversation root; missing means a reply in its thread. A message sent inside a thread is always answered in that thread. |

#### Teams global settings

| Field                                       | Type          | Required | Description                                                                                                                                                                                                                             |
| ------------------------------------------- | ------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spec.teamsSettings.appName`                | string        | no       | Teams app or bot name shown during user setup.                                                                                                                                                                                          |
| `spec.teamsSettings.tenantId`               | string (UUID) | no       | Microsoft Entra tenant ID for the bot.                                                                                                                                                                                                  |
| `spec.teamsSettings.appId`                  | string (UUID) | no       | Microsoft app (client) ID for the bot. The client secret stays in `credentialsSecretRef` as `teams-app-password`.                                                                                                                       |
| `spec.teamsSettings.replyOnlyWhenMentioned` | boolean       | no       | Deprecated: no longer decides whether a message is answered. The Teams reader does not read it; see [Who is answered](../how-to/connect-teams.md#who-is-answered). A stored value is kept for a previous release, which still reads it. |

At least one provider should be configured for the CRD to be useful, though the
schema does not enforce this.

### Telegram Upgrade Note

`spec.telegram[].chatType` is required for Telegram entries. Existing Telegram
CommunicationChannels created before this field must be updated to `private`,
`group`, or `supergroup`. The channel-reader skips entries with a missing or
unsupported `chatType` and logs a warning instead of guessing the chat boundary.

Workflow approval authorization now requires Telegram entries created by the
Profile UI verification flow with `confirmedByUserId`. Legacy Telegram entries
that only set `userIds` remain valid as channel-reader transport pre-filters,
but they do not verify users for workflow approvals. Users who previously relied
on `userIds` for Telegram approvals must re-verify the relevant conversation
after this change so the CommunicationChannel receives a `confirmedByUserId`
entry for that user.

## Status

host-context-controller (HCC) writes the status.

| Field                 | Type     | Description                                                                                                                                                         |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status.conditions[]` | object[] | Standard conditions with `type`, `status`, `reason`, `message` and `lastTransitionTime`. HCC writes one type, `SecretResolved`. It carries no `observedGeneration`. |

`SecretResolved` says whether the channel-reader of the channel's Host can read
the channel's credentials Secret. Control UI shows it as the Credentials badge.

| `status`  | `reason`                 | Meaning                                                                                                                                                                        |
| --------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `True`    | `SecretFound`            | The channel's own Secret exists and the reader is granted `get` on it.                                                                                                         |
| `True`    | `NoSecretRef`            | The channel names no Secret, so the reader needs none.                                                                                                                         |
| `False`   | `SecretNotFound`         | The channel names its own Secret, and that Secret does not exist.                                                                                                              |
| `False`   | `ReaderAccessNotGranted` | The channel names another Secret (see [Credentials Secret name](#credentials-secret-name)).                                                                                    |
| `Unknown` | `ReaderNotReconciled`    | The channel moved to another Host or now names its own Secret, and HCC could not set up the reader of its Host. The HCC log has the error; the Host resource does not show it. |

The stored condition stays as it is while HCC has not synced its list of
CommunicationChannels, and when a Host reconcile ends before the channel-reader
step, for example because the Host's own Secret is missing. In those two cases a
channel with no condition yet gets none, and a channel whose reference or Host
has just changed keeps the old verdict.

A Host reconcile can also reach the channel-reader step and fail there: it
cannot apply the reader's ServiceAccount, Role or RoleBinding, read the
credentials Secrets or apply the channel-reader Deployment. A channel that names
its own Secret then keeps a stored condition that is about the same Host and
Secret. Any other stored condition becomes `Unknown`, and a channel with no
condition yet gets none.

While the Host has no channel-reader Deployment, a change
to a credentials Secret writes nothing; the next Host reconcile that reaches the
channel-reader step writes the condition. HCC does not write to a channel whose
Host does not exist.

## Additional Printer Columns

`kubectl get channels` displays: Host, Telegram Groups, Email Groups, Teams Groups.

## Example

```yaml
apiVersion: clerum.io/v1alpha1
kind: CommunicationChannel
metadata:
  name: all-channels
spec:
  hostRef: chatllm
  telegram:
    - channelId: telegram1
      chatType: private
      userIds:
        - '111222333'
        - '444555666'
    - channelId: support-bot
      chatType: group
      userIds:
        - '123456789'
      replyOnlyWhenMentioned: true
    - channelId: supergroup-chat
      chatType: supergroup
      replyOnlyWhenMentioned: true
  email:
    - channelId: INBOX
      emails:
        - alice@example.com
        - bob@example.com
  slackSettings:
    workspaceId: T0123456789
    botHandle: Evenfire
```

## Related

- [Host CRD](host.md) -- references this channel via `spec.channels[]`
- [CRD Index](README.md)
- [Example](../../charts/clerum-crds/examples/channels.yaml)
