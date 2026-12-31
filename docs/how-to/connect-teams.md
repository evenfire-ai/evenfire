# How to: connect Microsoft Teams

Reach an evenfire agent from Microsoft Teams.

Teams is pushed, like Slack and unlike Telegram. `channel-reader` does not poll
Teams. Every message arrives as a Bot Framework activity on `webhook-proxy`,
which hands it to `workflow-approval-request-reader` and on to `channel-reader`.
Microsoft has to be able to reach your cluster before anything works, including
the code you send to link your account.

Teams also has a dependency the other providers do not. Registering the bot
requires the messaging endpoint, and that endpoint is derived from the channel
name, so you type the channel name first and the Control UI hands you the exact
command to run. Telegram gives you a token from BotFather immediately, and Slack
gives you a bot token as soon as the app exists. Teams gives you nothing until
the endpoint is settled.

## Before you start

| You need                        | Because                              |
| ------------------------------- | ------------------------------------ |
| Admin of the Teams organization | Enabling custom app upload           |
| The Teams desktop or web client | Installing the app                   |
| Admin in the Control UI         | Creating the channel                 |
| An existing agent (`Host`)      | `spec.hostRef` is required           |
| Node.js 20 or later             | Installing `@microsoft/teams.cli`    |
| A publicly reachable cluster    | Microsoft must reach `webhook-proxy` |

## Enable custom app upload

In the [Teams admin center](https://admin.teams.microsoft.com), open
**Teams apps → Setup policies**, click the name **Global (Org-wide default)**,
turn on **Upload custom apps**, and save.

That enables sideloading for everyone in the tenant, which is what you want on a
test tenant. Check it first, since it is often already on. In a production org,
create a separate policy instead and assign it under Users > Manage users > the
user > Policies > App setup policy. Direct assignment overrides the global
default, so an assigned user is governed by their own policy regardless of what
Global says.

**Verify from the CLI, not the admin center.** After the next section,
`teams status` prints a `Sideloading:` line:

```text
✔ Logged in as you@yourtenant.onmicrosoft.com
✔ Sideloading: enabled
```

`enabled` means the policy is live. That one line replaces clicking through
assignment screens, and it is also how you know propagation has finished. Policy
changes take Microsoft's own time, sometimes hours. If the install step fails
later, check this first.

## Install the Teams CLI

```shell
npm install -g @microsoft/teams.cli
teams --version
teams login          # add --device-code to avoid opening a browser
teams status
```

The install prints an `allow-scripts` warning about skipped build scripts for
`keytar` and `@azure/msal-node-extensions`. Ignore it. `keytar` ships a prebuilt
binary and login works without them. An `Azure CLI: not installed` line in
`teams status` is also fine; only the `--azure` path needs it.

## In the Control UI

1. Open **External Channels** and create a new channel.
2. Enter the channel name and pick the agent. **Settle the name now.** It is
   encoded into the endpoint, and channels cannot be renamed.
3. Choose the **Microsoft Teams** provider. The tab opens on Telegram, so this
   is an explicit click.
4. Enter the bot **Name**. This becomes the bot's display name in Teams, so a
   human-readable name like `Evenfire Support` is fine. Any non-empty name up to
   80 characters is accepted, matching what the CRD and the API allow. Avoid
   quotes and shell metacharacters, since the name is interpolated into the
   command you are about to copy.
5. There is no reply-behavior choice. The bot answers every message of a 1:1
   chat, and in a channel or a group chat it answers when it is addressed; see
   [Who is answered](#who-is-answered).

The panel now shows the `teams app create` command with your endpoint filled in.
Copy it and run it. The same command is available later on the channel's edit
page, which is also the repair path if you ever need to re-register.

### If your deployment has no public webhook origin

The Control UI works out the origin from
`NEXT_PUBLIC_WORKFLOW_APPROVAL_READER_BASE_URL`, or by deriving
`webhook.<domain>` when the page hostname starts with `app.`. On a deployment
where neither applies, including minikube and `localhost`, it cannot know your
public address.

You will see a warning and a command containing the literal placeholder
`https://<public-webhook-origin>`. Replace it with your public origin before
running the command, or set the environment variable so it is filled in
automatically. Do not run the command unedited: it registers a bot pointing at a
hostname that does not exist, and no message ever arrives.

The endpoint itself is deterministic. It is `/webhooks/teams/` plus a
percent-encoded target id, which is `teams:` followed by the base64url encoding
of `{"namespace":"channels","name":"<kebab-channel-name>"}`:

```text
/webhooks/teams/teams%3AeyJuYW1lc3BhY2UiOiJjaGFubmVscyIsIm5hbWUiOiJ0ZWFtcy1zdXBwb3J0In0
```

## Register the bot

```shell
teams app create \
  --name teams-support \
  --endpoint "https://webhook.example.com/webhooks/teams/teams%3A…" \
  --sign-in-audience myOrg \
  --env .env
```

**Run it from anywhere.** There is no project requirement and no scaffolding
step. Evenfire is the message server, so the quickstart's "create a project"
instructions do not apply. The working directory only decides where `.env`
lands. If you pass `--json` instead of `--env`, credentials come back on stdout
and no `.env` is written at all.

**`--sign-in-audience myOrg` matters.** `channel-reader` fetches its bot token
from `https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token`, which
only works for a single-tenant app. A multi-tenant registration needs the
`botframework.com` authority instead and fails with an `AADSTS` error. The CLI
documents `myOrg` and `multipleOrgs` as the accepted values but does not say
which one it defaults to, so pin it rather than assume.

The command prints a **Teams App ID**, a **Bot ID**, an **Install in Teams**
link, and writes `CLIENT_ID`, `TENANT_ID` and `CLIENT_SECRET`. On a
teams-managed bot the Teams App ID, Bot ID and `CLIENT_ID` are the same UUID;
do not go hunting for three different values.

**Short and long description need to differ.** `teams app create` sets both to
the app name. The Developer Portal requires them to be different, so before
installing, open the [Developer Portal](https://dev.teams.microsoft.com/apps),
select the app, and under **Basic information** give the long description its
own value. Do this regardless: it may be part of why the install link below
fails (see Troubleshooting), though that has not been confirmed.

## Enable file upload and download

Workflow results are delivered as files, which the bot cannot send unless the
manifest allows it.

**Do this before you install the app.** Microsoft documents that you "must
reinstall if you change any app configurations", and `supportsFiles` is a
configuration rather than a code change. An app installed from a manifest
without it keeps that manifest, so enabling it afterwards means updating or
reinstalling the app in every scope where it was added.

`YOUR_CLIENT_ID` below is the `CLIENT_ID` from your `.env`. On a teams-managed
bot the Teams App ID, the Bot ID and `CLIENT_ID` are the same UUID, so any of
the three works and there is nothing extra to look up.

> **Files only work in a one to one chat.** Microsoft's file consent APIs, which
> this uses, are documented as working in the `personal` context only and not in
> `channel` or `groupchat`. A workflow that produces a file will deliver it in a
> direct chat with the bot and will not deliver it in a channel. That is
> Microsoft's constraint, not ours, so test artifact delivery in a direct chat or
> you will conclude it is broken when it is behaving as designed.

```shell
teams app manifest update YOUR_CLIENT_ID --set-json 'bots[0].supportsFiles=true' --yes
```

**`--yes` is load-bearing.** Without it the command prints "Manifest update
requires --yes in non-interactive mode", changes nothing, and still looks like
it worked. The global `-y` you passed to `teams app create` does not carry over.
Confirm against the server rather than trusting the exit code:

```shell
teams app manifest download YOUR_CLIENT_ID ./verify.json
```

Expect `bots[0].supportsFiles` to be `true` and the manifest version to have
bumped.

**There is no checkbox for this in the current Developer Portal.** Microsoft
documents `supportsFiles` as a manifest property rather than a portal setting,
and older guidance pointing at App features > Bot > "Upload and download files"
describes a UI that the portal no longer presents. If you would rather not use
the CLI, edit the manifest directly under Configure > **App package editor**.

`teams app doctor YOUR_CLIENT_ID` is a useful checkpoint. It reports whether the
endpoint is reachable and shows `Sign-in audience: AzureADMyOrg` for a correctly
registered single-tenant bot.

## Create the channel in the Control UI

Then paste `CLIENT_ID`, `TENANT_ID` and `CLIENT_SECRET` into the Control UI and
create the channel. The secret is stored as `teams-app-password` in a Secret
named `cc-<channel-name>-credentials` in the `channels` namespace, and is
write-only: it renders masked and is never returned.

Before you create the channel, set "Who can talk to this agent". Keep "Everyone
in Evenfire", or choose "Only selected members and teams" and review the list. It
starts with everyone who has the agent: remove those who should not use the
channel, and add others. Both options give the agent to people: the first to every active Evenfire member and
to members who join later, the second to the people and teams you add. Members
who join later include anyone that a team Leader or Inviter invites, without an
operator's approval. Some new accounts do not get the agent: see
[New accounts that do not get the agent](manage-users-and-teams.md#new-accounts-that-do-not-get-the-agent).
To limit or undo this, see
[Agent access through external channels](manage-users-and-teams.md#agent-access-through-external-channels).

Treat the generated `.env` as a secret. Do not paste it into a document, a chat,
or a screenshot.

## Install the app in Teams

**For a channel or a group chat, add the two permissions first.** The bot answers in a
channel only when the app has `ChannelMessage.Read.Group`, and in a group chat only
when it has `ChatMessage.Read.Chat`. Add them to the manifest as described in
[Let the bot receive messages that do not mention it](#let-the-bot-receive-messages-that-do-not-mention-it).
If you install the app without them, you have to publish a new version later. Then
someone in each team and group chat has to accept the update or, when Teams does
not offer or allow it, remove the app and upload it again. A 1:1 chat does not
need them.

Open the install link, add the app, and optionally add it to a channel.

**A freshly created app is not in the catalog yet.** Teams publishes it on its
own schedule, and until that finishes the install link returns "This app cannot
be found". That is not a broken setup, and it is not a reason to re-run
`teams app create`, which would leave you with two bots. Observed on this
platform: the link failed on an app 22 minutes old and worked on one two days
old, so treat the wait as open-ended rather than a fixed number of minutes.

**To install now, upload the package instead.** This sideloads the app directly
and does not wait on the catalog, which makes it the reliable path on a
just-created app:

```shell
teams app package download YOUR_CLIENT_ID
```

Then in Teams: **Apps > Manage your apps > Upload an app > Upload a custom
app**, pick the generated `.zip`, and choose the channel during install rather
than adding it afterwards. Build the package _after_ the `supportsFiles` update and
the permissions above, so the uploaded manifest already carries them.

## Any cluster (CRD path)

Teams is declared as a `CommunicationChannel` bound to a `Host`, with the client
secret in a Secret in the `channels` namespace.

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: cc-teams-support-credentials
  namespace: channels
type: Opaque
stringData:
  teams-app-password: '…' # CLIENT_SECRET from the generated .env
---
apiVersion: clerum.io/v1alpha1
kind: CommunicationChannel
metadata:
  name: teams-support
  namespace: channels
spec:
  hostRef: 'chatllm'
  credentialsSecretRef:
    name: cc-teams-support-credentials
  teamsSettings:
    appName: 'teams-support'
    appId: '00000000-0000-0000-0000-000000000000' # CLIENT_ID
    tenantId: '00000000-0000-0000-0000-000000000000' # TENANT_ID
  teams:
    - channelId: '19:…@thread.tacv2' # Bot Framework conversation id
      tenantId: '00000000-0000-0000-0000-000000000000'
```

`metadata.name` decides the endpoint, so it cannot change later. Point
`Host.spec.channels` at the channel. See the
[CRD reference](../crds/communicationchannel.md).

The example has no `spec.access`, so nobody can talk to the agent yet. List the
ids of people and teams in `spec.access.users` and `spec.access.teams`; they
also need the agent. Before you set `spec.access.mode: workspace` with
`kubectl`, read
[Agent access through external channels](manage-users-and-teams.md#agent-access-through-external-channels):
it opens the channel but gives the agent to nobody.

## Confirm your Teams identity

**Teams recognizes most organization accounts automatically.** When you message
the bot, it looks you up in the conversation. If you are a member of the
channel's tenant (not a guest account) and the email of your Teams account
matches the email of your Evenfire profile, the bot recognizes you on your
first message and no code is needed. You must also be able to use the channel:
you have its agent and, when the channel is for "Only selected members and
teams", its list names you or one of your teams.

Evenfire checks a link made this way again when you send a message or decide an
approval and a day has passed since the link was made or last checked. The link
ends when Teams reports another email or a guest account, and you can then link
the account again only with a code. It stays otherwise. A check that could not
be completed, for example because a request to Teams failed, is repeated at your
next message or decision, unless lookups through that channel are paused. A link
confirmed with a code is not checked.

**Otherwise, link the account once with a code before trying to chat.** You need
a code when your Teams email differs from your Evenfire email or Teams reports
none, when you are a guest, or when you removed the link. If an administrator
removed it, ask them to let you in again first.
Until the account is linked, the agent will not act on your messages.

1. Open **Profile UI > Settings > Social channels > Teams** and choose
   **Connect Teams**. This is a tab under **Settings**, not the
   **Approval Channels** page in the sidebar, which is a different screen.
2. Start a connection and pick the Teams channel.
3. Copy the code it shows.
4. Open the conversation you want to connect. For a channel, add the bot to it
   first.
5. Send the verification command, with nothing else in the message:
   - 1:1 chat: `verify 123456`
   - Channel or group chat: `@YourBot verify 123456`

In a channel or a group chat the code needs the bot's name in the message
itself. Quoting one of the bot's messages is not enough, and neither is writing
in a thread the bot follows. A code sent without the bot's name, or next to a
mention of someone else, is ignored: the bot does not reply, and the code does
not reach the agent.

The bot replies `Teams identity confirmed.` and the account shows as connected.
The code expires, so if it lapses, start the connection again rather than
resending the old one.

When the bot cannot find out whether the code was accepted, it says so:

> I could not confirm whether this Teams account was linked. On the profile UI, open Social channels > Teams to check. If it is not linked there, request a new code and send it again.

If the bot cannot recognize or find a link for your account, it tells you that
it cannot accept messages from that account and points you to **Connect Teams**.
In a channel or a group chat only you see that notice, in the thread or chat
where you wrote; in a 1:1 chat it is a normal message. If your account is linked
but you have no access to the bot in that conversation, the notice says to ask
your admin for access, and it is private in the same way.

When your message addresses the bot (a 1:1 chat, a message that names the bot,
or a button press), you get up to five of these notices in any 60 minutes in
each conversation, whichever the reason. For any other message, such as a reply
without a mention in a thread the bot follows, you get each notice at most once
per conversation per day. The threads of a channel count as one conversation. If
200 people and conversations already have such notices within the hour, the bot
sends none to a new one until a place is free, and `channel-reader` logs it. The
once-a-day notices have their own limit of 50 in the same way, and the public
message below counts towards it. All the bots and apps that one `channel-reader`
serves share both limits.

If Teams refuses to deliver the private notice, the bot posts one public
message in the same place instead:

> I can't accept messages from this account. If you think that is wrong, contact your administrator.

It gives no reason and no profile link, and it is posted at most once per
conversation per day, however many people it applies to. When Teams does not say
whether the private notice was delivered (a timeout or a server error), the bot
posts nothing in public, and the notice counts as sent.

When the bot cannot check your access at that moment, it says so:

> Messages and button clicks sent here are not reaching the assistant right now. Wait a minute, then try again. If this keeps happening, contact your administrator.

In a channel or a group chat only you see it, at most once a minute; in a 1:1
chat it is a normal message. If Teams refuses to deliver it in private, the bot
posts the same text in public, at most once a minute per conversation.

When your message addresses the bot but could not be handed to the agent, the
bot answers in the same place, in a normal message, at most once a minute for each
person in a conversation:

> Your message may not have reached me. If I don't reply in a minute, send it again.

A message refused because the bot got too many requests in a minute gets no
answer. Neither does a message in a channel that names this bot and another one, when
the bot cannot check who takes part in the thread at that moment.

### Links without a conversation

Confirming links your Teams account to your Evenfire user. The link is keyed by
the Teams tenant and your Microsoft Entra object id, so it is the same link for
every conversation of that tenant. Deleting a communication channel does not
end a link. The link's conversations on that channel are removed, and your next
message through another Teams communication channel of the same tenant that you
can access resolves to the same Evenfire user. A link with no conversation is
listed apart, with the tenant id in its **Tenant** column. The person sees it
in the Profile UI, page **Social channels**, tab **Teams**, under **Linked
identities without a conversation**, and removes it with **Remove**. An
administrator sees it in the Control UI, under **Users & Teams**, on the user's
page, tab **Linked accounts**, under **Identities without a conversation**, and
removes it with **Remove**. If the link gained a conversation after the list was
loaded, **Remove** is refused and the list reloads; the link is then removed
with that conversation: **Delete connection** in the Profile UI or **Revoke** in
the Control UI, either of which ends the link for every conversation of that
tenant. Retiring the user ends it as well.

A removal by an administrator also excludes the person from the tenant: neither
the email nor a code links them again until an administrator
[reverts the exclusion](manage-users-and-teams.md#agent-access-through-external-channels).

## Talk to the agent

Message the bot in a 1:1 chat, or mention it in a channel or a group chat. In a
channel or a group chat it answers only when the app has
[the permission for it](#let-the-bot-receive-messages-that-do-not-mention-it). In a
channel the reply arrives in a thread. Tool progress appears as the agent works, and a failed tool renders as a short sentence rather than a raw
error, for example
`GitHub search unavailable (authentication problem). Ask your administrator.`
The full error goes to the logs, not to chat.

### Who is answered

| Where you write          | The bot answers                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------- |
| 1:1 chat                 | Every message.                                                                         |
| Channel, a new post      | A post that mentions the bot, anywhere in the text.                                    |
| Channel, inside a thread | A reply that mentions the bot, and the replies in a thread that the bot follows alone. |
| Group chat               | A message that mentions the bot, or that quotes one of the bot's messages.             |

Only a mention of this bot counts. A message that mentions a person, a team or
another bot does not address it. The agent reads those other names as `@Name`.
When you quote a message, the agent also gets the quoted text; see
[What the agent reads before it answers](#what-the-agent-reads-before-it-answers).
A message that holds only the bot's mention does not reach the agent. The bot
answers it with "Tell me what you need in the same message as the mention.", at
most once a minute per conversation.

**The bot follows a channel thread** once a person who has access to the bot
mentions it there, or when people reply under a post the bot wrote. From then
on, replies in that thread need no mention. A mention by a person without access
does not make the bot follow the thread. If the message holds more than the
mention, that person can get the notice described under
[Confirm your Teams identity](#confirm-your-teams-identity). An approval command
or a `verify` code does not make the bot follow a thread, although it mentions
the bot. A mention with nothing else in the message does.

If Evenfire cannot check the person's access or record the mention in time, a
message that names no other bot is still handled, but the bot may not follow the
thread. A later mention by a person with access makes the bot follow it.

**Naming another bot stops the follow-up.** Once a message in a thread the bot
follows names another bot, the thread is shared: that message is answered only
if it also mentions this bot, and from then on every reply in the thread needs a
mention. This holds whoever writes the message, with or without access to the
bot. A first message that mentions this bot and another bot starts the thread
already shared. The thread stays shared for good. A thread is also shared when
two bots that are both connected to this Evenfire installation follow it.
Another bot that was named before this bot joined the thread, or while Evenfire
was still checking the mention that makes it join, does not count. If
the message that names the other bot could not be processed and Teams does not
deliver it again, the thread is not shared, and the bot goes on answering
replies there until another bot is named again.

The bot does not follow a group chat. Each message there needs a mention or a
quote.

Replies without a mention, and quotes in a group chat, reach the bot only after
you add the permissions of
[the section below](#let-the-bot-receive-messages-that-do-not-mention-it).
Without them Teams delivers only 1:1 messages, messages that mention the bot, and
button presses.

### What the agent reads before it answers

When the bot answers in a channel or a group chat, `channel-reader` first reads the
conversation around your message from Microsoft Graph and gives it to the model as
context, with the name of who wrote each message. Your message stays the only
request.

| Where you write          | What the agent reads                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| Channel, a new post      | The newest posts of the channel, without their replies.                                            |
| Channel, inside a thread | The first post and the newest replies, also when you reply without a mention in a followed thread. |
| Group chat               | The newest messages of the chat.                                                                   |
| 1:1 chat                 | Only your message, and the messages it quotes.                                                     |

- **How much.** At most the newest `CLERUM_TEAMS_CONTEXT_MAX_MESSAGES` messages, set
  on `channel-reader` (default 200, maximum 500; any other value stops the service
  at startup). Your message and the first post of a thread are not counted. The newest
  are passed up to 256,000 characters in all, and the model is told that earlier ones
  are missing.
- **Whose messages.** People linked to an Evenfire user, full members of your
  organization who are still in the conversation, this bot and the other Evenfire
  bots of the tenant. Messages of guests who are not linked, of people outside the
  organization and of other apps are left out, and the model gets only their number.
  One read checks at most 50 people who are not linked; the rest are left out, and so
  is anyone whom Teams could not confirm at that moment.
- **Who asks.** The model gets the name that your messages have in that conversation,
  so it knows which ones are yours. In a 1:1 chat it gets your name only when you
  quote one of your own messages. Without a name it gets your Teams id.
- **What of each message.** Its title and its text, with the address of each web link whose text is
  something else. Files, images, cards and forwarded messages are
  not read.
- **Quotes.** A quote inside those messages, or in your own message, is shown when
  its author is one of the above; otherwise the model is told that there is a quote
  it cannot see. In a 1:1 chat only quotes of the bot or of your own messages are
  shown. Teams can cut a long quoted text.

Evenfire does not save the messages it reads. When a question waits for an approval,
the name of the person who asked is saved with it. Slack has its own rules; see
[Connect Slack](connect-slack.md#what-the-app-reads-before-it-answers).

**When the conversation cannot be read, the agent does not run.** The bot answers
with a text that says why:

| The text says                                     | What to do                                                                                                                                                                                                                                                           |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The bot does not have permission to read messages | Accept the app's update in Teams. If there is none, or Teams refuses it, check that the published version has [the permissions](#let-the-bot-receive-messages-that-do-not-mention-it). If it does, remove the app from that team or chat and upload the new package. |
| `rate_limited`                                    | Microsoft limits reads to about one per second for each conversation. Send the question again a little later.                                                                                                                                                        |
| `conversation_not_found`                          | Microsoft Graph does not find the thread, channel or chat. It may have been deleted.                                                                                                                                                                                 |
| `team_unknown`                                    | Teams did not say which team the channel is in, or `workflow-approval-request-reader` is older than `channel-reader`; see [Upgrade order](#upgrade-order).                                                                                                           |
| `teams_unavailable`                               | Microsoft did not answer as expected, or the bot reconnected during the read. The reason is in the log of `channel-reader`, event `teams_context_read_failed`.                                                                                                       |
| `sender_check_unavailable`, `host_upgrading`      | Evenfire could not check who may be included. If it lasts, check `mcp-host` and control-api, and the [upgrade order](#upgrade-order).                                                                                                                                |

### Let the bot receive messages that do not mention it

Two resource-specific application permissions make Teams deliver the messages
that do not mention the bot, and let the bot read the conversation it is asked
in. **In a channel or a group chat the bot needs them to answer**: without them it
answers a mention with a text that says the permission is missing. A 1:1 chat
does not need them. Each one applies only to a team or chat where the app is
installed and where someone accepted it:

| Permission                  | What the app receives and can read                       |
| --------------------------- | -------------------------------------------------------- |
| `ChannelMessage.Read.Group` | Every message people write in the channels of that team. |
| `ChatMessage.Read.Chat`     | Every message people write in that group chat.           |

Teams does not deliver messages that other bots write. The first permission also
lets control-api ask Microsoft Graph who wrote the first message of a thread,
which is how the bot recognizes a thread under its own post. A message that does
not address the bot does not start an answer. The agent can read it later, when
someone asks it something in the same conversation; see
[What the agent reads before it answers](#what-the-agent-reads-before-it-answers).

**Add them only after the release that supports them is deployed on every
service.** See [Upgrade order](#upgrade-order). An older reader takes a mention
of anybody for a mention of the bot, so with the permissions on it would act on
messages meant for others.

1. Add both permissions to the app manifest, in
   `authorization.permissions.resourceSpecific`. Keep the entries that are
   already there:

   ```json
   {
     "authorization": {
       "permissions": {
         "resourceSpecific": [
           { "name": "ChannelMessage.Read.Group", "type": "Application" },
           { "name": "ChatMessage.Read.Chat", "type": "Application" }
         ]
       }
     }
   }
   ```

   Edit the manifest in the
   [Developer Portal](https://dev.teams.microsoft.com/apps), under Configure >
   **App package editor**. You can also add them there under Configure >
   **Permissions**: the first one in **Team permissions**, the second one in
   **Chat/Meeting permissions**
   ([Microsoft's steps](https://learn.microsoft.com/en-us/microsoftteams/platform/agents-in-teams/enable-receive-all-chat-messages#update-permissions-by-using-developer-portal)).
   Microsoft also requires `webApplicationInfo.id` to be
   the app's `CLIENT_ID`; see
   [Declare RSC permission requirements](https://learn.microsoft.com/en-us/microsoftteams/platform/graph-api/rsc/declare-resource-specific-consent-requirements).

2. Raise the manifest `version` and publish or upload the new version the same
   way you installed the app. An installed app keeps the manifest it was
   installed with, so the permissions need a new app version.
3. **In each team and in each group chat, someone there accepts the update.**
   Microsoft lets a team owner or member accept for a team and a chat member
   accept for a chat, unless a policy of your organization restricts it. Until
   someone accepts, only messages that mention the bot arrive from that team or
   chat, and the bot answers them with a text that says the permission is missing.

   **If Teams offers no update, or refuses the new version, remove the app from that
   team or chat and upload the new package there.** We saw this once, with an app
   that had been installed without `webApplicationInfo`: Teams said that the new
   version changes the app's Microsoft Entra app id, and asked to remove the
   current app first.

After that, `webhook-proxy` receives every message of those teams and chats, and
its limits count them all. For busy teams, read
[Microsoft Teams volume](../../webhook-proxy/README.md#microsoft-teams-volume)
before you add the permissions.

## Approvals over Teams

A Teams session runs at `allow_all` unless the Host ceiling or that sender's
Teams cap is lower (see
[Configure approvals](configure-approvals.md#approval-modes)). At `allow_all`
it has no approval step: a guardrail `ask` and a `cron_manage` `create` or
`enable` on a stateless Host are refused, and every other tool call runs with
no approval message.

In Teams the approval mode is fixed. A message that is exactly
`approval-mode manual`, `approval-mode auto` or `approval-mode allow-all` is
not sent to the agent and changes nothing; the Host answers
`Approval mode is fixed at allow_all on this channel and cannot be changed. Effective mode is <mode>.`,
where the mode is the lowest of `allow_all`, the Host ceiling and the sender's
channel cap.

When a workflow needs a decision, an approval card arrives in the conversation.
Choosing an option records the decision and the agent continues. The buttons
work everywhere without a mention.

A typed command also decides: `/approve`, `/approve always`, `/deny`,
`/approve <workflow>` and `/deny <workflow>`, or the same with a backslash
(`\approve`). In a 1:1 chat type the command alone. In a channel or a group chat
the message needs the bot's name, also in a thread the bot follows:
`@YourBot /approve`. In a group chat, quoting one of the bot's messages names it
too. Apart from that mention or quote, the message must hold nothing but the
command: with a mention of a person or of another bot it is ordinary text and
decides nothing.

Without the bot's name, a command in a channel or a group chat decides nothing,
and a linked sender with access gets this reply:

> Approval commands must mention this bot. Send it again starting with a mention of me, for example: @bot /approve

Every Evenfire bot that receives the command replies this way, and none acts on
a command meant for another one. For that reason the approval messages in
channels and group chats ask you to use the buttons and do not suggest a
command. The prompt of a scheduled task still suggests `/approve`; in a channel
or a group chat, write the bot's name before it.

Approving with an "always" option is sticky for that tool. A later run will not
prompt again until the decision is cleared, which looks like a broken approval
flow when it is not.

## Upgrade order

The release that adds [thread follow-ups](#who-is-answered) is deployed in this
order: control-api, `workflow-approval-request-reader` (the reader), then
`channel-reader` and `mcp-host`, and last the two app permissions. This is not
the order of a Slack release, where `channel-reader` goes before the reader. If
a team or chat has already accepted the permissions, `channel-reader` and
`mcp-host` go before the reader here too. The reasons, and how to check that
every Host has rolled, are in
[Teams thread follow-ups rollout order](../deploy/releases-and-upgrades.md#teams-thread-follow-ups-rollout-order).

The release after that one, which lets the agent
[read the conversation](#what-the-agent-reads-before-it-answers), has another
order: control-api and `mcp-host`, then the reader, then `channel-reader`. Deploy it
once your teams and chats have accepted the permissions. See
[Teams conversation context rollout order](../deploy/releases-and-upgrades.md#teams-conversation-context-rollout-order).

A Teams channel stored with `replyOnlyWhenMentioned: false` ("All messages")
follows the same rule as every other channel (see
[Who is answered](#who-is-answered)); the stored value no longer decides.

## Rolling back

**Once a team or a chat has accepted the permissions, do not roll back to a
version from before thread follow-ups. Fix the defect forward.** The permissions
stay on when the services are rolled back, so the previous version receives
every message. That version takes a mention of anybody for a mention of the bot
and removes all mentions from the text, so `@OtherBot /approve` would decide an
approval of this bot, although the command was meant for the other one. Rolling
back only `channel-reader` is not safe either: the reader of this release hands
it a bare `/approve`, and the previous `channel-reader` decides it.

While nobody has accepted the permissions, you can roll that release back in the
reverse order: `channel-reader` and `mcp-host`, then the reader, then
control-api.

Before rolling the reader back to a version from before the release that adds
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

## Troubleshooting

**The bot refuses someone's messages.** Open **Refusals** in the row menu of the
channel in the Control UI. It lists them with their sender and the reason: see
[Refused messages](../surfaces/control-ui.md#refused-messages).

**Nothing arrives, but the channel saved.** Almost always the endpoint. Confirm
the registered endpoint matches the channel's current name, and that the origin
is publicly reachable. `teams app doctor YOUR_CLIENT_ID` reports reachability.

A wrong endpoint is not fatal. The messaging endpoint stays editable in the
[Teams Developer Portal](https://dev.teams.microsoft.com/apps). Only
`CLIENT_ID`, `TENANT_ID` and the secret are fixed once created, so repair by
pasting the correct URL rather than registering a second bot.

**A channel was deleted and recreated under a different name.** The derived
endpoint changed with it. Update the bot's messaging endpoint in the portal.

**The app will not install.** The sideloading policy has not propagated, or the
signed-in user is not the one it was assigned to. Check `teams status` rather
than guessing.

**The install link says "This app cannot be found."** Clicking the
**Install in Teams** link `teams app create` prints, right after creation,
returns this even though the app exists and is visible in the Developer Portal.
It reads like the create failed. It did not: re-running `teams app create` in
response leaves you with two bots.

This is the catalog catching up, and waiting does eventually clear it, but the
wait is open-ended: observed failing on an app 22 minutes old and working on one
two days old. Do not plan around a number.

Three ways past it, most reliable first:

1. **Upload the package** (see "Install the app in Teams" above). This sideloads
   the app and never consults the catalog, so it works on an app created
   seconds ago.
2. Use **Preview in Teams** from the
   [Developer Portal](https://dev.teams.microsoft.com/apps) instead of the
   printed link; it also bypasses the catalog lookup.
3. Wait, then regenerate the link and try again:

```shell
teams app get YOUR_CLIENT_ID --install-link
```

**The bot cannot get a token.** An `AADSTS` error means the app is multi-tenant.
`channel-reader` needs single-tenant; `teams app doctor` should report
`Sign-in audience: AzureADMyOrg`.

**File delivery does nothing.** `supportsFiles` was never actually saved. Re-run
the manifest update with `--yes` and verify by downloading the manifest.

**You lost the install link.**

```shell
teams app get YOUR_CLIENT_ID --install-link
teams app list                              # every app with its id
```

**Messages arrive and are rejected.** `workflow-approval-request-reader` refuses
any medium absent from `WORKFLOW_APPROVAL_READER_ENABLED_MEDIA`. The code
default and the shipped manifests both include `teams`, so this only happens
when your Deployment replaces the default with a list that omits `teams`.

## See also

- [Connect Slack](./connect-slack.md), which has the same push architecture
- [Connect Telegram](./connect-telegram.md), which is polled instead
- [Configure approvals](./configure-approvals.md)
